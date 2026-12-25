// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/skill-loading-config-row2423.test.ts
// specs/skill-on-demand-loading.md (row 2423): the `skills.loadMode` and `skills.onDemand` settings in the
// config file reach a real app; a scripted loopback model shows what each request carries.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import type { PermissionBrokerResult } from "@orvlet/contracts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

const allow = {
  requestPermission: async (): Promise<PermissionBrokerResult> => ({ decision: "allow", reason: "Approved once" }),
};

async function writeConfig(config: unknown): Promise<void> {
  await writeFile(join(home.home, ".orvlet", "cli", "config.json"), JSON.stringify(config));
}


async function openApp() {
  return createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: allow,
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "build" } as never,
  });
}

async function turn(app: Awaited<ReturnType<typeof openApp>>, text: string): Promise<string> {
  model.script.push({ text: ["Ok."] });
  const before = model.turnRequests.length;
  await app.submitPrompt({ text });
  assert.ok(model.turnRequests.length > before, "the turn reached the model");
  return JSON.stringify(model.turnRequests.at(-1));
}

async function writeSkill(name: string): Promise<void> {
  const dir = join(home.workspace, ".orvlet", "skills", name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Skill ${name}.\n---\nINSTRUCTIONS-${name.toUpperCase()} ${"detail ".repeat(100)}\n`);
}

test("row 2423: the config settings choose which skills are in the request and which wait for the model", { timeout: 120_000 }, async () => {
  await writeSkill("alpha-skill");
  await writeSkill("beta-skill");

  // Default: nothing inline.
  await writeConfig({ skills: { includeBundled: false } });
  let app = await openApp();
  try {
    const body = await turn(app, "default");
    assert.match(body, /alpha-skill/u, "the catalog names the skill");
    assert.doesNotMatch(body, /INSTRUCTIONS-ALPHA/u);
  } finally {
    await app.close();
  }

  // Inline with beta selected for on-demand loading.
  await writeConfig({ skills: { includeBundled: false, loadMode: "inline", onDemand: ["beta-skill"] } });
  app = await openApp();
  try {
    const body = await turn(app, "inline");
    assert.match(body, /INSTRUCTIONS-ALPHA/u, "the unselected skill's instructions are inline");
    assert.doesNotMatch(body, /INSTRUCTIONS-BETA/u, "the selected skill waits for the model");
    assert.match(body, /beta-skill/u, "but it is still in the catalog");
  } finally {
    await app.close();
  }

  // An invalid mode is refused or ignored, never inline.
  await writeConfig({ skills: { includeBundled: false, loadMode: "everything" } });
  app = await openApp().catch(() => undefined) as Awaited<ReturnType<typeof openApp>>;
  if (app) {
    try {
      const body = await turn(app, "invalid");
      assert.doesNotMatch(body, /INSTRUCTIONS-ALPHA/u, "an unknown mode never inlines");
    } finally {
      await app.close();
    }
  }
});
