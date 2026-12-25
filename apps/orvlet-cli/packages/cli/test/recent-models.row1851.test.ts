// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/recent-models.row1851.test.ts
// Row 1851 (specs/tui-v537-cli-refresh.md): the CLI remembers the last models switched to and
// `/model recent` offers them as a short selection that switches the current task's model.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createCommandCenter } from "../src/command-center/create.ts";
import { readTuiPreferences } from "../src/tui-preferences/file.ts";

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

const OPTIONS = ["a", "b", "c", "d", "e", "f", "g"].map((name) => ({
  ref: { providerId: "local", modelId: `model-${name}` },
  label: `Model ${name.toUpperCase()}`,
  providerLabel: "Local",
  reasoning: { levels: [{ value: "medium", label: "medium" }], defaultLevel: "medium" },
  properties: {},
}));

type Reply = { response?: string; selection?: { items: Array<{ id: string; command: string; meta?: string }> } };

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-recent-models-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "tui.json");
  let model = "local/model-a";
  const app = {
    sessionId: "s",
    traceId: "t",
    getModel: () => model,
    getThoughtLevel: () => "medium",
    listModels: async () => OPTIONS,
    setModel: async (selection: { providerId: string; modelId: string }) => {
      model = `${selection.providerId}/${selection.modelId}`;
      return { model, thoughtLevel: "medium" };
    },
    listThoughtLevels: async () => ["medium"],
    submitPrompt: async () => ({ response: "model" }),
  };
  const submit = createCommandCenter({
    getApp: async () => app as never,
    getMode: () => "build",
    tuiPreferencesPath: path,
    resumeApp: async () => {
      throw new Error("not used");
    },
  } as never);
  return { path, run: async (text: string) => (await submit({ text } as never, {} as never)) as Reply };
}

test("switching models records the newest five, newest first, without duplicates", async () => {
  const { path, run } = await harness();
  assert.match((await run("/model recent")).response ?? "", /No recent models yet/u);
  for (const name of ["a", "b", "c", "d", "e", "f"]) await run(`/model local/model-${name}`);
  await run("/model local/model-c");
  const saved = await readTuiPreferences(path);
  assert.equal(saved.status, "ok");
  assert.deepEqual(saved.status === "ok" ? saved.preferences.recentModels : [], [
    "local/model-c",
    "local/model-f",
    "local/model-e",
    "local/model-d",
    "local/model-b",
  ]);
});

test("/model recent offers the recents as a selection whose rows switch the model", async () => {
  const { run } = await harness();
  await run("/model local/model-b");
  await run("/model inline-not-a-model");
  await run("/model model-d");
  const reply = await run("/model recent");
  assert.ok(reply.selection, "a selection is returned");
  assert.deepEqual(reply.selection.items.map((item) => item.id), ["local/model-d", "local/model-b"]);
  assert.deepEqual(reply.selection.items.map((item) => item.command), ["/model local/model-d", "/model local/model-b"]);
  assert.equal(reply.selection.items[0]!.meta, "current");
  const switched = await run(reply.selection.items[1]!.command);
  assert.match(switched.response ?? "", /Model switched to local\/model-b/u);
  assert.equal((await run("/model recent")).selection!.items[0]!.id, "local/model-b", "the chosen model moves to the top");
});
