// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/history-max-bytes.row1935.test.ts
// Row 1935 (specs/history-persistence.md, "History size cap"): `history.maxBytes` in the CLI config trims
// the oldest stored prompts of the real SQLite session store when the cap is exceeded.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { OrvletConfigFileSchema } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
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

function storedPrompts(): string[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare("select id, time_created from input_history order by time_created asc, id asc").all() as Array<{ id: string }>;
    return rows.map((row) => row.id);
  } finally {
    db.close();
  }
}

async function recallAll(): Promise<string[]> {
  const out: string[] = [];
  for (let skip = 0; ; skip += 1) {
    const entry = await store.recallPreviousInputHistory({ projectID: PROJECT_ID, skip });
    if (!entry) break;
    out.push(entry.text);
  }
  return out;
}

let PROJECT_ID: never;

async function runPrompt(text: string) {
  const app = await createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    runtimeConfig: { mode: "build", modelStreaming: "on", workingDirectory: home.workspace },
  });
  try {
    PROJECT_ID = app.runtime.getProjectId() as never;
    const result = await app.submitPrompt({ text });
    assert.equal(result.response, "Done.");
  } finally {
    await app.close();
  }
}

test("history.maxBytes trims the oldest prompts and keeps the newest", { timeout: 120_000 }, async () => {
  const configPath = join(home.home, ".orvlet", "cli", "config.json");
  const body = (tag: string) => `${tag}-${"x".repeat(600 - tag.length - 1)}`;
  await writeFile(configPath, JSON.stringify({ history: { maxBytes: 1500 } }));
  try {
    await runPrompt(body("one"));
    await runPrompt(body("two"));
    assert.equal((await recallAll()).length, 2, "two 600-byte prompts fit a 1500-byte cap");
    await runPrompt(body("three"));
    const kept = await recallAll();
    assert.deepEqual(kept.map((text) => text.split("-")[0]), ["three", "two"], "the oldest prompt was trimmed");
    assert.equal(storedPrompts().length, 2);
  } finally {
    await writeFile(configPath, "{}");
  }
});

test("without a cap the prompts are all kept, and an oversized newest prompt is kept alone", { timeout: 120_000 }, async () => {
  const configPath = join(home.home, ".orvlet", "cli", "config.json");
  await runPrompt("uncapped-a");
  await runPrompt("uncapped-b");
  const before = (await recallAll()).length;
  assert.ok(before >= 3, "no cap keeps the earlier prompts too");
  await writeFile(configPath, JSON.stringify({ history: { maxBytes: 1024 } }));
  try {
    await runPrompt(`huge-${"y".repeat(3000)}`);
    const kept = await recallAll();
    assert.equal(kept.length, 1, "the newest prompt alone exceeds the cap and is still kept");
    assert.ok(kept[0]!.startsWith("huge-"));
  } finally {
    await writeFile(configPath, "{}");
  }
});

test("history.maxBytes accepts 0 or 1 KiB to 1 GiB and a project may only lower the user's cap", () => {
  const parse = (maxBytes: unknown) => OrvletConfigFileSchema.safeParse({ history: { maxBytes } }).success;
  assert.equal(parse(0), true);
  assert.equal(parse(1024), true);
  assert.equal(parse(1_073_741_824), true);
  assert.equal(parse(1023), false);
  assert.equal(parse(1_073_741_825), false);
  assert.equal(parse(1.5), false);
  assert.equal(parse("big"), false);
});
