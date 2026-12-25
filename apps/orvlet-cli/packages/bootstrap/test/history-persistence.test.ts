// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/history-persistence.test.ts
// specs/history-persistence.md: `none` from the Host or the CLI config records no accepted prompt in
// the real SQLite session store; `save-all` records it. The turn itself is unaffected.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { OrvletConfigFileSchema } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { appSettingsSchema } from "@orvlet/shared";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let dbPath: string;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  dbPath = getSessionDbPath(createConfig({ env: home.env }));
  store = await SqliteSessionStore.openStartup({ dbPath });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

function promptRows(text: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare("select count(*) as n from input_history where text = ?")
      .get(text) as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

async function runPrompt(text: string, historyPersistence?: "save-all" | "none") {
  const app = await createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    runtimeConfig: {
      mode: "build",
      modelStreaming: "on",
      workingDirectory: home.workspace,
      ...(historyPersistence ? { historyPersistence } : {}),
    },
  });
  try {
    const result = await app.submitPrompt({ text });
    assert.equal(result.response, "Done.");
  } finally {
    await app.close();
  }
}

test("save-all records the accepted prompt in input_history", { timeout: 60_000 }, async () => {
  await runPrompt("remember this prompt");
  assert.equal(promptRows("remember this prompt"), 1);
  await runPrompt("remember this too", "save-all");
  assert.equal(promptRows("remember this too"), 1);
});

test("the Host's none records no prompt and the turn still completes", { timeout: 60_000 }, async () => {
  await runPrompt("host says none", "none");
  assert.equal(promptRows("host says none"), 0);
});

test("the CLI config's none records no prompt even when the Host says save-all", { timeout: 60_000 }, async () => {
  const configPath = join(home.home, ".orvlet", "cli", "config.json");
  await writeFile(configPath, JSON.stringify({ history: { persistence: "none" } }));
  try {
    await runPrompt("config says none", "save-all");
    assert.equal(promptRows("config says none"), 0);
  } finally {
    await writeFile(configPath, "{}");
  }
  await runPrompt("config restored");
  assert.equal(promptRows("config restored"), 1);
});

test("history settings accept only the two values", () => {
  assert.equal(OrvletConfigFileSchema.safeParse({ history: { persistence: "none" } }).success, true);
  assert.equal(OrvletConfigFileSchema.safeParse({ history: { persistence: "all" } }).success, false);
  assert.equal(appSettingsSchema.parse({ historyPersistence: "none" }).historyPersistence, "none");
  assert.equal(appSettingsSchema.parse({ historyPersistence: "all" }).historyPersistence, "save-all");
  assert.equal(appSettingsSchema.parse({ historyPersistence: 7 }).historyPersistence, undefined);
});
