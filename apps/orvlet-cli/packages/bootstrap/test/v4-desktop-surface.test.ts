// The fake Local Host must launch the same presentation surface as the real desktop:
// specs/standalone-desktop.md and specs/intelligent-answers.md, "Runner".
import assert from "node:assert/strict";
import { test } from "node:test";
import { requestText, startProtocolAgent } from "./v4-host-harness.ts";

test("the desktop protocol harness includes desktop presentation guidance", { timeout: 60_000 }, async () => {
  const minimalHarness = await startProtocolAgent(() => ({ text: "Desktop ready." }), {
    modelProperties: { contextWindow: 8192 },
  });
  try {
    const ack = await minimalHarness.host.command("createSession", null, {
      workspaceId: minimalHarness.home.workspace,
      config: { mode: "build" },
    });
    assert.equal(ack.status, "accepted");
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await minimalHarness.host.subscribe(sessionId);
    const sent = await minimalHarness.host.command("sendText", sessionId, { text: "Say that the desktop is ready." });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await minimalHarness.host.waitForAnswer(sessionId, "Desktop ready.");
    assert.ok(minimalHarness.model.turnRequests.length > 0, "the real protocol runtime reached the fixture model");
    const minimalText = requestText(minimalHarness.model.turnRequests[0]!);
    assert.match(minimalText, /# Orvlet Desktop/u);
    assert.match(minimalText, /absolute path/u, "desktop file links use the desktop presentation contract");
  } finally {
    await minimalHarness.close();
  }

  // Compact profile (> 8K) adds interactive answer guidance (`orvlet-ui`) alongside desktop file links.
  const compactHarness = await startProtocolAgent(() => ({ text: "Desktop ready." }), {
    modelProperties: { contextWindow: 32_768 },
  });
  try {
    const ack = await compactHarness.host.command("createSession", null, {
      workspaceId: compactHarness.home.workspace,
      config: { mode: "build" },
    });
    assert.equal(ack.status, "accepted");
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await compactHarness.host.subscribe(sessionId);
    const sent = await compactHarness.host.command("sendText", sessionId, { text: "Say that the desktop is ready." });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await compactHarness.host.waitForAnswer(sessionId, "Desktop ready.");
    assert.ok(compactHarness.model.turnRequests.length > 0, "the real protocol runtime reached the fixture model");
    const compactText = requestText(compactHarness.model.turnRequests[0]!);
    assert.match(compactText, /# Orvlet Desktop/u);
    assert.match(compactText, /orvlet-ui/u, "native interactive answers are part of the desktop prompt");
    assert.match(compactText, /absolute path/u, "desktop file links use the desktop presentation contract");
  } finally {
    await compactHarness.close();
  }
});
