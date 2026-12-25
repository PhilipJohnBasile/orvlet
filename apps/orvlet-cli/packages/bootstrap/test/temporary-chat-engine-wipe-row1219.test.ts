// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/temporary-chat-engine-wipe-row1219.test.ts
// specs/temporary-chat.md and specs/orvlet-engine-cache-and-reasoning.md ("Session wipe"): a real
// protocol-agent temporary chat talks to a scripted Orvlet Engine on 127.0.0.1 (provider `orvlet-engine`);
// discarding the chat asks that engine, once, to wipe exactly the prompt-cache keys the chat used. An
// ordinary chat that is only closed is not wiped, and a second discard asks for nothing.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { after, before } from "node:test";
import { rememberedOrvletEngineSessionCount, forgetAllOrvletEngineSessions } from "@orvlet/adapters/model";
import { startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
const script: ModelStep[] = [];
// What the Host hands the agent per request for the Orvlet Engine provider: its running loopback
// endpoint and request-scoped bearer (specs/orvlet-engine.md, "Provider binding").
const BEARER = `engine-${"b".repeat(48)}`;

before(async () => {
  forgetAllOrvletEngineSessions();
  harness = await startProtocolAgent(() => script.shift() ?? { text: "Done." }, {
    providerId: "orvlet-engine",
    templateId: "orvlet-engine",
  });
  harness.host.serverResponders.set("interaction/requestProviderRuntimeHeaders", () => ({
    headersApplied: true,
    requestAuth: { apiKey: BEARER, baseUrl: `http://127.0.0.1:${harness.model.port}/v1` },
  }));
});

after(async () => {
  await harness.close();
});

const sessionKey = (sessionId: string) =>
  `orvlet-${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}`;

async function chat(temporary: boolean, answer: string) {
  const ack = await harness.host.command("createSession", null, {
    workspaceId: harness.home.workspace,
    config: { mode: "yolo" },
    ...(temporary ? { temporary: true } : {}),
  });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  script.push({ text: answer });
  const sent = await harness.host.command("sendText", sessionId, { text: `Say ${answer}` });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, answer);
  return sessionId;
}

test("discarding a temporary chat wipes the engine caches its requests used, once", { timeout: 90_000 }, async () => {
  const model = harness.model;
  const temporaryId = await chat(true, "Temporary answer");
  const keptId = await chat(false, "Kept answer");
  assert.equal(rememberedOrvletEngineSessionCount(), 1, "only the temporary chat's engine endpoint is remembered");
  const engineRequestsBefore = model.engineRequests.length;
  assert.equal(engineRequestsBefore, 0, "nothing asks the engine to wipe while chats are open");

  const deleted = await harness.host.command("deleteSession", temporaryId, {});
  assert.equal(deleted.status, "accepted", JSON.stringify(deleted));
  await harness.host.waitFor(() => model.engineRequests.length > 0, 20_000, "the engine wipe request");

  const wipes = model.engineRequests;
  assert.ok(wipes.length >= 1);
  for (const wipe of wipes) {
    assert.equal(wipe.method, "POST");
    assert.equal(wipe.path, "/orvlet/cache/wipe");
    assert.deepEqual(Object.keys(wipe.body), ["prompt_cache_key"]);
    assert.equal(wipe.authorization, `Bearer ${BEARER}`, "the wipe carries the same request-scoped bearer");
  }
  const keys = new Set(wipes.map((wipe) => String(wipe.body.prompt_cache_key)));
  assert.ok(keys.has(sessionKey(temporaryId)), "the temporary chat's own cache key is wiped");
  assert.ok(!keys.has(sessionKey(keptId)), "another chat's key is never named");
  assert.ok(![...keys].some((key) => key.includes(temporaryId)), "the session id itself is never sent");

  // A closed ordinary chat keeps its engine cache (its own cold tier is the user's opt-in), and a
  // chat that was already wiped asks for nothing again.
  const count = wipes.length;
  const secondDelete = await harness.host.command("deleteSession", temporaryId, {});
  void secondDelete;
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(model.engineRequests.length, count, "no second wipe for the same chat");
  const closed = await harness.host.command("deleteSession", keptId, {});
  assert.equal(closed.status, "accepted", JSON.stringify(closed));
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.ok(
    ![...model.engineRequests].some((wipe) => wipe.body.prompt_cache_key === sessionKey(keptId)),
    "closing an ordinary chat does not wipe it",
  );
  assert.equal(rememberedOrvletEngineSessionCount(), 0, "nothing of either chat stays in memory");
});
