// Synthetic runtime/storage only. This file never constructs a provider or agent process.
import assert from "node:assert/strict";
import test from "node:test";
import { MessageHistoryImpl } from "../src/agent/message-history.js";
import { hydrateMessageHistoryFromSession } from "../src/agent/session-history-hydrator.js";
import { applyFreshScheduledContext } from "../src/runtime/methods/scheduled-context-boundary.js";
import { persistCompactSummary } from "../src/runtime/methods/compact-summary-persistence.js";
import { buildRuntimeProviderRequestMessages } from "../src/runtime/helpers/runtime-provider-request-messages.js";
import { admitPrompt } from "../src/runtime/methods/prompt-admission.js";

const trace = { traceId: "trace-fixture", sessionId: "session-fixture" } as never;
function fixture() {
  const history = new MessageHistoryImpl(); history.init("System instructions");
  history.addUser("SENTINEL_3242_NEVER_REPLAY");
  const messages: any[] = [{ info: { id: "old", sessionID: "session-fixture", role: "user", time: { created: 1 } }, parts: [{ id: "old-p", type: "text", text: "SENTINEL_3242_NEVER_REPLAY" }] }];
  const runtime: any = {
    sessionId: "session-fixture", latestConversationMessageId: "old", messageHistory: history,
    config: {}, readFileState: new Map([["old", {}]]), pluginInstructions: { resetSent() {} },
    getSessionModelSelection: () => ({ providerId: "synthetic", modelId: "fixture" }), getTools: () => [],
    sessionStore: { async readTarget() { return null; }, async saveSessionEntry() {}, async removeMessage({messageID}: any) { const i = messages.findIndex(m => m.info.id === messageID); if (i >= 0) messages.splice(i, 1); } },
    async persistMessage(info: any) { messages.push({ info, parts: [] }); },
    async persistPart(part: any) { messages.find(m => m.info.id === part.messageID).parts.push(part); },
    persistCompactSummary(...args: any[]) { return (persistCompactSummary as any).apply(runtime, args); },
  };
  return { runtime, history, messages };
}
function providerInput(history: MessageHistoryImpl, mid: boolean) {
  return JSON.stringify(buildRuntimeProviderRequestMessages({ config: {} }, {
    entries: history.toRuntimeEntries(), model: { properties: { supportsMidConversationSystem: mid } } as never,
  }));
}
test("two fresh cuts exclude sentinel across provider projection switches and cold hydration while retaining transcript", async () => {
  const { runtime, messages } = fixture();
  for (let i = 0; i < 2; i++) {
    await applyFreshScheduledContext(runtime, trace);
    for (const mid of [false, true]) assert.ok(!providerInput(runtime.messageHistory, mid).includes("SENTINEL_3242"));
    const cold = new MessageHistoryImpl(); cold.init("System instructions");
    await hydrateMessageHistoryFromSession({ history: cold, messages });
    for (const mid of [true, false]) assert.ok(!providerInput(cold, mid).includes("SENTINEL_3242"));
    assert.ok(!providerInput(cold, true).includes("SECOND_SENTINEL"));
    assert.ok(JSON.stringify(messages).includes("SENTINEL_3242"), "visible stored history remains");
    assert.equal(runtime.readFileState.size, 0);
    assert.equal(runtime.promptCacheGeneration, i + 1);
    runtime.messageHistory = cold;
    runtime.messageHistory.addUser("SECOND_SENTINEL");
  }
});
test("goal present/unreadable and failed boundary persistence leave history intact", async () => {
  for (const fail of ["goal", "goal-read", "persist"]) {
    const { runtime, history } = fixture();
    if (fail === "goal") runtime.sessionStore.readTarget = async () => ({ status: "complete" });
    if (fail === "goal-read") runtime.sessionStore.readTarget = async () => { throw new Error("unreadable goal"); };
    if (fail === "persist") runtime.persistPart = async () => { throw new Error("write failure"); };
    const before = JSON.stringify(history.toRuntimeEntries());
    await assert.rejects(applyFreshScheduledContext(runtime, trace));
    assert.equal(JSON.stringify(history.toRuntimeEntries()), before);
  }
});
test("fresh admission refuses held queue, in-flight work and missing automation identity without reserving or steering", async () => {
  for (const state of ["queued", "in-flight", "missing-id"]) {
    let reserved = false;
    const runtime: any = {
      sessionStore: { async readTarget(){return null;} },
      async rebuildProjection() { return { pendingSteerInputs: state === "queued" ? [{}] : [] }; },
      hasActiveOrQueuedTurnWork: () => state === "in-flight", activeTurn: state === "in-flight" ? { turnId: "active" } : undefined,
      reserveTurnStart() { reserved = true; throw new Error("must not reserve"); },
      steerTurn() { throw new Error("must not steer"); },
    };
    const result = await admitPrompt.call(runtime, "scheduled", undefined, {
      freshProviderSession: true, requireIdle: true, ...(state !== "missing-id" ? { automationId: "automation-fixture" } : {}),
    });
    assert.equal(result.kind, "rejected"); assert.equal(reserved, false);
  }
});
