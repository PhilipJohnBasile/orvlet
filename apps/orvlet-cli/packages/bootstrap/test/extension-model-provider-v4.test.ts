// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/extension-model-provider-v4.test.ts
// specs/extensions-model-providers.md through the desktop's protocol: a fake Local Host drives the
// real protocol agent over NDJSON in an isolated home with an allowed extension model provider. A
// new task created with the extension model in its draft configuration answers the composer's
// sendText (which carries the selection, as the desktop submits it) from the extension; a
// switchModelConfig to the configured model and back works; the configured model only answers its
// own turn.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { findWorkspaceExtension, resolveExtensionPaths, updateExtensionSettings } from "../src/extensions/index.ts";
import { startProtocolAgent } from "./v4-host-harness.ts";

const EXTENSION = `
export default function (orvlet: any) {
  orvlet.registerModelProvider({
    id: "echo",
    title: "Echo models",
    models: [{ id: "echo-1", title: "Echo 1", contextWindow: 65536, maxOutputTokens: 2048 }],
    async *stream(request: any) {
      const last = request.messages[request.messages.length - 1];
      const said = typeof last.content === "string"
        ? last.content
        : last.content.map((block: any) => block.text ?? "").join("");
      yield { type: "text", text: "Extension heard: " + said.trim().split("\\n").pop() };
      yield { type: "finish", reason: "stop" };
    },
  });
}
`;

const SELECTION = { providerId: "ext:user:echo:echo", modelId: "echo-1", options: { reasoningLevel: "default" } };

test("a desktop task runs on an allowed extension model and switches to and from it", { timeout: 120_000 }, async () => {
  const harness = await startProtocolAgent(() => ({ text: "Configured model answer." }), {
    prepareHome: async (home) => {
      await mkdir(join(home.home, ".orvlet", "extensions"), { recursive: true });
      await writeFile(join(home.home, ".orvlet", "extensions", "echo.ts"), EXTENSION);
      const found = await findWorkspaceExtension({ env: home.env, workspacePath: home.workspace, plugins: [] }, "user:echo");
      assert.ok(found?.hash);
      const saved = await updateExtensionSettings(resolveExtensionPaths(home.env).settingsFile, "user:echo", {
        modelProviderGrant: { id: "echo", approvedHash: found.hash },
      });
      assert.deepEqual(saved, { ok: true });
    },
  });
  try {
    const { host, model } = harness;
    const ack = await host.command("createSession", null, {
      workspaceId: harness.home.workspace,
      config: {
        mode: "build",
        modelSelection: SELECTION,
        provider: SELECTION.providerId,
        model: SELECTION.modelId,
        thought: "default",
      },
    });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);

    const sent = await host.command("sendText", sessionId, { text: "hello there", modelSelection: SELECTION, mode: "build" });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await host.waitForAnswer(sessionId, "Extension heard: hello there", 30_000);
    assert.equal(model.turnRequests.length, 0, "the configured model received no turn request");

    // Switch to the configured model, then back to the extension model.
    const toConfigured = await host.command(
      "switchModelConfig",
      sessionId,
      { provider: "fixture", model: "fixture-model", thought: "default" },
      host.casBase(sessionId),
    );
    assert.equal(toConfigured.status, "accepted", JSON.stringify(toConfigured));
    await host.command("sendText", sessionId, { text: "and now?" });
    await host.waitForAnswer(sessionId, "Configured model answer.", 30_000);
    assert.equal(model.turnRequests.length, 1);

    const back = await host.command(
      "switchModelConfig",
      sessionId,
      { provider: SELECTION.providerId, model: SELECTION.modelId, thought: "default" },
      host.casBase(sessionId),
    );
    assert.equal(back.status, "accepted", JSON.stringify(back));
    await host.command("sendText", sessionId, { text: "once more" });
    await host.waitForAnswer(sessionId, "Extension heard: once more", 30_000);
    assert.equal(model.turnRequests.length, 1, "the extension answered; the configured model was not asked");
  } finally {
    await harness.close();
  }
});

test("a desktop task cannot switch to an extension model whose provider is not allowed", { timeout: 120_000 }, async () => {
  const harness = await startProtocolAgent(() => ({ text: "Configured model answer." }), {
    prepareHome: async (home) => {
      await mkdir(join(home.home, ".orvlet", "extensions"), { recursive: true });
      await writeFile(join(home.home, ".orvlet", "extensions", "echo.ts"), EXTENSION);
    },
  });
  try {
    const { host } = harness;
    const ack = await host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    const refused = await host.command(
      "switchModelConfig",
      sessionId,
      { provider: SELECTION.providerId, model: SELECTION.modelId, thought: "default" },
      host.casBase(sessionId),
    );
    assert.notEqual(refused.status, "accepted", JSON.stringify(refused));
    assert.equal((refused as { reasonCode?: string }).reasonCode, "provider.notInRegistry", JSON.stringify(refused));
  } finally {
    await harness.close();
  }
});
