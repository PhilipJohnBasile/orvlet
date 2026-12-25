// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/feature-switches.test.ts
// specs/cli-run-overrides.md: `features.compact` and `features.rewind` (from `--enable/--disable`,
// `--config` or a config file) reach their runtime owners. A real app, a real SQLite session store
// and a scripted loopback model; nothing contacts the network.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { parseCliConfigOverrides } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import type { RuntimeConfigPatch } from "@orvlet/contracts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

const REWIND_OFF =
  "Rewind is turned off for this run (features.rewind = false). Checkpoints are still recorded.";

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;

before(async () => {
  model = await startFakeModel([], { reportPromptTokensFromBody: true });
  home = await createAcpHome(model.port);
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({
    dbPath: getSessionDbPath(createConfig({ env: home.env })),
  });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

function app(configOverrides: RuntimeConfigPatch | undefined, compact?: { contextWindow: number }) {
  return createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    ...(configOverrides ? { configOverrides } : {}),
    runtimeConfig: {
      modelStreaming: "on",
      workingDirectory: home.workspace,
      ...(compact ? { compact } : {}),
    },
  });
}

test("--disable rewind refuses /rewind; the default still runs it", { timeout: 60_000 }, async () => {
  const off = await app(parseCliConfigOverrides({ disable: ["rewind"] }));
  try {
    const result = await off.submitPrompt({ text: "/rewind latest" });
    assert.equal(result.response, REWIND_OFF);
    const status = await off.submitPrompt({ text: "/rewind status" });
    assert.notEqual(status.response, REWIND_OFF, "status stays available");
  } finally {
    await off.close();
  }
  const on = await app(undefined);
  try {
    const result = await on.submitPrompt({ text: "/rewind latest" });
    assert.notEqual(result.response, REWIND_OFF);
  } finally {
    await on.close();
  }
});

async function compactBoundaries(configOverrides: RuntimeConfigPatch | undefined): Promise<number> {
  // A small context window makes automatic compaction due after a few long prompts.
  const instance = await app(configOverrides, { contextWindow: 4_000 });
  try {
    const filler = "Background notes for the record. ".repeat(120);
    let boundaries = 0;
    for (let index = 0; index < 4; index += 1) {
      const result = await instance.submitPrompt({ text: `${index}: ${filler}` });
      boundaries += result.events.filter((event) => event.type === "compact_boundary").length;
    }
    return boundaries;
  } finally {
    await instance.close();
  }
}

test("--disable compact turns automatic compaction off; the default compacts", { timeout: 120_000 }, async () => {
  assert.ok((await compactBoundaries(undefined)) > 0, "the default compacts a full context");
  assert.equal(await compactBoundaries(parseCliConfigOverrides({ disable: ["compact"] })), 0);
});
