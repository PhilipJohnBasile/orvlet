// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/hook-assistant-display-row1918.test.ts
// specs/hooks.md, "Display hooks" (row 1918): an AssistantDisplay command hook rewrites or hides an
// assistant message as it is shown, while the stored message and what the model is sent stay as the
// model wrote them. A real app, a real SQLite store, a scripted loopback model and a real command
// hook; the clients' rows come from the real projection fed with the session's real events, live
// and again from the stored transcript (cold).
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import type { SessionEvent } from "@orvlet/contracts";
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
let hookScript: string;
const events: SessionEvent[] = [];

/** Rewrites the key; hides a message that says HIDE-ME; changes nothing else. */
const HOOK_SOURCE = `
const fs = require("node:fs");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const text = String(input.text);
const out = { hookSpecificOutput: { hookEventName: "AssistantDisplay" } };
if (text.includes("HIDE-ME")) out.hookSpecificOutput.hide = true;
else if (text.includes("api-key-123")) out.hookSpecificOutput.displayText = text.replaceAll("api-key-123", "[key hidden]");
else process.exit(0);
process.stdout.write(JSON.stringify(out));
`;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
  hookScript = join(home.home, "display-hook.cjs");
  await writeFile(hookScript, HOOK_SOURCE);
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
    runtimeConfig: {
      modelStreaming: "on",
      workingDirectory: home.workspace,
      mode: "build",
      hooks: {
        enabled: true,
        timeoutMs: 20_000,
        maxOutputBytes: 32_768,
        events: { AssistantDisplay: [{ hooks: [{ type: "command", command: `"${process.execPath}" "${hookScript}"` }] }] },
      },
    } as never,
  });
}

function rowTexts(projection: ProductProjection): Array<{ text: string; hidden?: boolean; rewritten?: boolean }> {
  return projection
    .getSnapshot()
    .rows.window.flatMap((row) =>
      row.kind === "assistantText" ? [{ text: row.text, hidden: row.hidden, rewritten: row.displayRewritten }] : [],
    );
}

test("a rewritten message is shown rewritten; the stored text and the next model request keep the original", { timeout: 90_000 }, async () => {
  events.length = 0;
  const app = await createApp();
  try {
    model.script.push({ text: ["Your key is api-key-123, keep it safe."] });
    const result = await app.submitPrompt({ text: "what is my key" });
    assert.equal(result.response, "Your key is api-key-123, keep it safe.", "the turn's stored answer is the model's");

    // What the user's client shows: the projection of the session's real events.
    const sessionId = String(app.sessionId);
    const live = new ProductProjection(sessionId, "epoch");
    for (const event of events) live.applyEvent(event);
    assert.deepEqual(rowTexts(live), [{ text: "Your key is [key hidden], keep it safe.", hidden: undefined, rewritten: true }]);

    // The stored transcript keeps the model's text; the display is kept beside it.
    const messages = await store.messages({ sessionID: app.sessionId as never });
    const assistant = messages.find((message) => message.info.role === "assistant")!;
    const stored = assistant.parts.filter((part) => part.type === "text").map((part) => (part as { text: string }).text).join("");
    assert.equal(stored, "Your key is api-key-123, keep it safe.");
    assert.deepEqual((assistant.info.metadata as { assistantDisplay?: unknown }).assistantDisplay, { text: "Your key is [key hidden], keep it safe." });

    // A cold client (reload) shows the same rewrite.
    const cold = new ProductProjection(sessionId, "epoch-cold");
    for (const event of synthesizeEventsFromMessages(messages, { sessionId })) cold.applyEvent(event);
    assert.deepEqual(rowTexts(cold).map((row) => row.text), ["Your key is [key hidden], keep it safe."]);

    // The model sees what it wrote on the next request.
    model.script.push({ text: ["Noted."] });
    await app.submitPrompt({ text: "thanks" });
    const request = JSON.stringify(model.turnRequests.at(-1));
    assert.ok(request.includes("api-key-123"), "the original text is in the history sent to the model");
    assert.ok(!request.includes("[key hidden]"), "the rewrite is never sent to the model");
  } finally {
    await app.close();
  }
});

test("a hidden message is hidden from the client and still stored", { timeout: 90_000 }, async () => {
  events.length = 0;
  const app = await createApp();
  try {
    model.script.push({ text: ["HIDE-ME private note"] });
    await app.submitPrompt({ text: "say something private" });
    const sessionId = String(app.sessionId);
    const live = new ProductProjection(sessionId, "epoch");
    for (const event of events) live.applyEvent(event);
    assert.deepEqual(rowTexts(live), [{ text: "", hidden: true, rewritten: true }]);
    const messages = await store.messages({ sessionID: app.sessionId as never });
    assert.ok(JSON.stringify(messages).includes("HIDE-ME private note"), "the message is still in the transcript");
    const cold = new ProductProjection(sessionId, "epoch-cold");
    for (const event of synthesizeEventsFromMessages(messages, { sessionId })) cold.applyEvent(event);
    assert.deepEqual(rowTexts(cold).map((row) => row.hidden), [true]);
  } finally {
    await app.close();
  }
});

test("a hook that has nothing to say changes nothing", { timeout: 90_000 }, async () => {
  events.length = 0;
  const app = await createApp();
  try {
    model.script.push({ text: ["Plain answer."] });
    await app.submitPrompt({ text: "plain" });
    const live = new ProductProjection(String(app.sessionId), "epoch");
    for (const event of events) live.applyEvent(event);
    assert.deepEqual(rowTexts(live), [{ text: "Plain answer.", hidden: undefined, rewritten: undefined }]);
    assert.equal(events.some((event) => event.type === "assistant_display_updated"), false);
  } finally {
    await app.close();
  }
});
