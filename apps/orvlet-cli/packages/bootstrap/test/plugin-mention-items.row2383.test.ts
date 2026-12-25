// Needs the built core, adapters, contracts and shared packages to include row 2383: run after `pnpm --filter @orvlet/shared --filter @orvlet/contracts --filter @orvlet/adapters --filter @orvlet/core build`, with ORVLET_TEST_REBUILT=1.
// Run with: ORVLET_TEST_REBUILT=1 pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/plugin-mention-items.row2383.test.ts
// specs/plugin-mention-items.md end to end through the real agent: a plugin on disk declares `mentionItems` in its manifest,
// the session's plugin catalog carries them, and a prompt that carries the chosen item as `plugin-item://` sends the item's
// content to the model, naming the plugin. Nothing is attached for a different (unselected) item.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";
import { newSession, startAgent } from "./client-protocol-helpers.ts";

let model: FakeModel;
let home: AcpHome;
let pluginDir: string;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  pluginDir = join(home.home, "plugins-under-test", "notes");
  await mkdir(join(pluginDir, ".claude-plugin"), { recursive: true });
  await writeFile(
    join(pluginDir, ".claude-plugin", "plugin.json"),
    JSON.stringify({
      name: "notes",
      version: "1.0.0",
      description: "Notes plugin",
      mentionItems: [
        { id: "style", title: "Style guide", description: "House writing rules", content: "ALWAYS-USE-PLAIN-WORDS-MARKER" },
        { id: "secret", title: "Other item", content: "UNSELECTED-ITEM-MARKER" },
      ],
    }),
  );
});

after(async () => {
  await model.close();
  await home.cleanup();
});

test("a chosen plugin item reaches the model with the plugin named; an unselected one does not", { timeout: 180_000, skip: process.env.ORVLET_TEST_REBUILT !== "1" }, async () => {
  // The plugin folder is configured before the session starts: the session's plugin catalog is frozen at its start.
  await mkdir(join(home.home, ".orvlet", "cli"), { recursive: true });
  await writeFile(join(home.home, ".orvlet", "cli", "config.json"), JSON.stringify({ plugins: { dirs: [pluginDir] } }));
  const agent = await startAgent(home, { orvlet: { experimentalApi: true } });
  try {
    const sessionId = await newSession(agent, home.workspace);
    const pluginId = "notes@inline";

    model.script.push({ text: ["Noted."] });
    const text = `Please apply [@notes: Style guide](plugin-item://${encodeURIComponent(pluginId)}/style) to this draft.`;
    const before = model.turnRequests.length;
    const prompted = await agent.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    assert.equal(prompted.error, undefined, JSON.stringify(prompted.error));
    const sent = JSON.stringify(model.turnRequests.slice(before));
    assert.match(sent, /ALWAYS-USE-PLAIN-WORDS-MARKER/u, "the chosen item's content reached the model");
    assert.match(sent, /from the plugin \\"notes\\"/u, "the plugin is named");
    assert.doesNotMatch(sent, /UNSELECTED-ITEM-MARKER/u, "an item the user did not choose is not sent");
  } finally {
    await agent.stop();
  }
});
