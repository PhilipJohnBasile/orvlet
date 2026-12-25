// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/zai-provider.row2921.test.ts
// Row 2921: a provider added from the `zai` template (aimed at a loopback server that speaks the same chat-completions API) completes a chat with a tool call.
// The live api.z.ai leg needs the owner's key and is not run here.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { startProtocolAgent } from "./v4-host-harness.ts";

test("a zai-template provider completes a chat and a tool call", { timeout: 120_000 }, async () => {
  const script = [
    { toolCall: { id: "call_zai", name: "Write", arguments: { file_path: "glm.txt", content: "glm ok\n" } } },
    { text: "Wrote glm.txt." },
  ];
  const harness = await startProtocolAgent(() => script.shift() ?? { text: "Done." }, { providerId: "zai", templateId: "zai" });
  try {
    const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    const sent = await harness.host.command("sendText", sessionId, { text: "Write glm.txt" });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await harness.host.waitForAnswer(sessionId, "Wrote glm.txt.", 60_000);
    assert.ok(existsSync(join(harness.home.workspace, "glm.txt")), "the tool call ran");
  } finally {
    await harness.close();
  }
});
