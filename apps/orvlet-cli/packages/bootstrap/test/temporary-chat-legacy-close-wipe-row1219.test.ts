// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/temporary-chat-legacy-close-wipe-row1219.test.ts
// specs/orvlet-engine-cache-and-reasoning.md "Session wipe": the legacy `session/close` does not purge a
// temporary chat (its marker stays for the quit sweep), so it must not forget the chat's engine record
// either. The quit sweep then still wipes the chat's engine cache.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { forgetAllOrvletEngineSessions, rememberedOrvletEngineSessionCount } from "@orvlet/adapters/model";
import { startProtocolAgent, type ModelStep } from "./v4-host-harness.ts";

const BEARER = `engine-${"c".repeat(48)}`;
const sessionKey = (sessionId: string) => `orvlet-${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}`;

test("a temporary chat closed through session/close is still wiped by the quit sweep", { timeout: 90_000 }, async () => {
  forgetAllOrvletEngineSessions();
  const script: ModelStep[] = [];
  const harness = await startProtocolAgent(() => script.shift() ?? { text: "Done." }, {
    providerId: "orvlet-engine",
    templateId: "orvlet-engine",
  });
  let closed = false;
  try {
    harness.host.serverResponders.set("interaction/requestProviderRuntimeHeaders", () => ({
      headersApplied: true,
      requestAuth: { apiKey: BEARER, baseUrl: `http://127.0.0.1:${harness.model.port}/v1` },
    }));
    const ack = await harness.host.command("createSession", null, {
      workspaceId: harness.home.workspace,
      config: { mode: "yolo" },
      temporary: true,
    });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    script.push({ text: "Legacy answer" });
    await harness.host.command("sendText", sessionId, { text: "Say it" });
    await harness.host.waitForAnswer(sessionId, "Legacy answer");
    assert.equal(rememberedOrvletEngineSessionCount(), 1);

    const response = await harness.host.call("session/close", { sessionId });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    assert.equal(rememberedOrvletEngineSessionCount(), 1, "the record waits for the purge that will wipe it");
    assert.equal(harness.model.engineRequests.length, 0);

    // Quit: the agent's shutdown sweep purges its own temporary chats and wipes their engine caches.
    await harness.close();
    closed = true;
    const keys = harness.model.engineRequests.map((request) => request.body.prompt_cache_key);
    assert.ok(keys.includes(sessionKey(sessionId)), JSON.stringify(harness.model.engineRequests));
    assert.equal(rememberedOrvletEngineSessionCount(), 0);
  } finally {
    if (!closed) await harness.close();
  }
});
