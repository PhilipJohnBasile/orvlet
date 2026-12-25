// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/assistant-message-edit-row2677.test.ts
// specs/assistant-message-edit.md (row 2677): editing a finished assistant message's answer and thinking
// text. A real app, a real SQLite store and a scripted loopback model; the clients' rows come from the
// real projection fed with the session's real events, live and again from the stored transcript (cold),
// and the NEXT model request is read from the loopback model.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import type { MessageId, SessionEvent } from "@orvlet/contracts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { synthesizeEventsFromMessages } from "../src/orvlet-protocol-v4/transcript-hydration.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
const events: SessionEvent[] = [];

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

async function createApp() {
  return createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    eventSink: { onSessionEvent: async (event: SessionEvent) => { events.push(event); } },
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "build" } as never,
  });
}

function rowTexts(projection: ProductProjection): { answer: string[]; thinking: string[] } {
  const rows = projection.getSnapshot().rows.window;
  return {
    answer: rows.flatMap((row) => (row.kind === "assistantText" ? [row.text] : [])),
    thinking: rows.flatMap((row) => (row.kind === "reasoning" ? [row.text] : [])),
  };
}

test("an edited answer and thinking reach the rows, the transcript and the next model request", { timeout: 120_000 }, async () => {
  events.length = 0;
  const app = await createApp();
  try {
    model.script.push({ reasoning: ["Original thinking 2677"], text: ["Original answer 2677"] });
    await app.submitPrompt({ text: "first question" });
    const sessionId = String(app.sessionId);
    const messages = await store.messages({ sessionID: app.sessionId as never });
    const assistant = messages.find((message) => message.info.role === "assistant")!;

    const result = await app.runtime.editAssistantMessage({
      messageId: assistant.info.id as MessageId,
      text: "Edited answer 2677",
      reasoning: "Edited thinking 2677",
      traceContext: {} as never,
    });
    assert.deepEqual(result, { ok: true, changed: true });

    const live = new ProductProjection(sessionId, "epoch");
    for (const event of events) live.applyEvent(event);
    assert.deepEqual(rowTexts(live), { answer: ["Edited answer 2677"], thinking: ["Edited thinking 2677"] });

    const edited = await store.messages({ sessionID: app.sessionId as never });
    const cold = new ProductProjection(sessionId, "epoch-cold");
    for (const event of synthesizeEventsFromMessages(edited, { sessionId })) cold.applyEvent(event);
    assert.deepEqual(rowTexts(cold), { answer: ["Edited answer 2677"], thinking: ["Edited thinking 2677"] });

    model.script.push({ text: ["Noted."] });
    await app.submitPrompt({ text: "second question" });
    const request = JSON.stringify(model.turnRequests.at(-1));
    assert.ok(request.includes("Edited answer 2677"), "the next request carries the edited answer");
    assert.ok(request.includes("Edited thinking 2677"), "the next request carries the edited thinking");
    assert.ok(!request.includes("Original answer 2677"), "the original answer is not sent");
    assert.ok(!request.includes("Original thinking 2677"), "the original thinking is not sent");
  } finally {
    await app.close();
  }
});

test("an edit while no turn has run is refused for a message that does not exist", { timeout: 60_000 }, async () => {
  const app = await createApp();
  try {
    const result = await app.runtime.editAssistantMessage({ messageId: "missing" as MessageId, text: "x", traceContext: {} as never });
    assert.deepEqual(result, { ok: false, reasonCode: "guard.assistantEditTargetMissing" });
  } finally {
    await app.close();
  }
});
