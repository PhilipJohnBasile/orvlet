// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/skills-settings-rows-1892-1896-1941.test.ts
// specs/reload-command.md ("Automatic skill reload") and specs/skill-run-settings.md ("System
// skills", "Inline shell"): a real app, a scripted loopback model and real files.
// - row 1892: a skill added or edited on disk is in the next turn's request without /reload or a
//   restart, the change is announced, and a skill file that cannot be read produces a warning;
// - row 1896: `skills.includeBundled: false` leaves the bundled system skills out;
// - row 1941: `skills.inlineShell: false` loads a custom command's `!` blocks as plain text.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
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

const sessionEvents: Array<{ type: string; payload?: { summary?: string } }> = [];

async function openApp() {
  return createOrvletApp({
    eventSink: { onSessionEvent: async (event: { type: string; payload?: { summary?: string } }) => { sessionEvents.push(event); } },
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
  const serialized = JSON.stringify(model.turnRequests.at(-1));
  return serialized;
}

async function writeSkill(name: string, description: string): Promise<string> {
  const dir = join(home.workspace, ".orvlet", "skills", name);
  await mkdir(dir, { recursive: true });
  const file = join(dir, "SKILL.md");
  await writeFile(file, `---\nname: ${name}\ndescription: ${description}\n---\nBody of ${name}.\n`);
  return file;
}

test("row 1892: skill edits on disk reach the running task without /reload", { timeout: 120_000 }, async () => {
  await writeConfig({});
  await writeSkill("alpha-skill", "Original alpha description");
  const app = await openApp();
  try {
    const first = await turn(app, "first");
    assert.match(first, /alpha-skill/u);
    assert.doesNotMatch(first, /beta-skill/u);

    await writeSkill("beta-skill", "Brand new beta");
    await writeSkill("alpha-skill", "Edited alpha description");
    const second = await turn(app, "second");
    assert.match(second, /beta-skill/u, "a skill added while the task is open is offered");
    assert.match(second, /Edited alpha description/u, "an edited description is used");
    assert.doesNotMatch(second, /Original alpha description/u);

    // The change is announced as a notice row in the conversation.
    assert.ok(
      sessionEvents.some((event) => event.type === "context_reloaded" && /beta-skill/u.test(event.payload?.summary ?? "")),
      "a notice names the added skill",
    );

    // A skill file that cannot be read produces a warning, and the rest keep working.
    const broken = await writeSkill("broken-skill", "Cannot be read");
    await chmod(broken, 0o000);
    try {
      const third = await turn(app, "third");
      assert.match(third, /beta-skill/u);
      assert.ok(
        sessionEvents.some((event) => event.type === "context_reloaded" && /could not be read/u.test(event.payload?.summary ?? "")),
        "a warning names the unreadable skill file",
      );
    } finally {
      await chmod(broken, 0o644);
    }
    // Removing a skill removes it from the next request.
    await import("node:fs/promises").then(({ rm }) => rm(join(home.workspace, ".orvlet", "skills", "beta-skill"), { recursive: true }));
    const fourth = await turn(app, "fourth");
    assert.doesNotMatch(fourth, /beta-skill/u);
  } finally {
    await app.close();
  }
});

test("row 1896: skills.includeBundled false leaves the bundled system skills out", { timeout: 120_000 }, async () => {
  await writeSkill("project-skill", "A project skill that always loads");
  await writeConfig({});
  const withBundled = await openApp();
  let bundledMarker: string | undefined;
  try {
    const body = await turn(withBundled, "hello");
    assert.match(body, /project-skill/u);
    // The bundled guide plugin's skills carry the plugin prefix.
    bundledMarker = /orvlet-guide:[a-z0-9-]+/u.exec(body)?.[0];
  } finally {
    await withBundled.close();
  }
  assert.ok(bundledMarker, "the bundled orvlet-guide skills are offered by default");

  await writeConfig({ skills: { includeBundled: false } });
  const withoutBundled = await openApp();
  try {
    const body = await turn(withoutBundled, "hello again");
    assert.match(body, /project-skill/u, "project skills still load");
    assert.doesNotMatch(body, /orvlet-guide:/u, "no bundled system skill is offered");
  } finally {
    await withoutBundled.close();
  }
});

test("row 1941: skills.inlineShell false loads a custom command's shell blocks as plain text", { timeout: 120_000 }, async () => {
  const commands = join(home.workspace, ".orvlet", "commands");
  await mkdir(commands, { recursive: true });
  const marker = join(home.workspace, "shell-ran.txt");
  await writeFile(join(commands, "stamp.md"), `---\ndescription: Stamp\n---\nResult: !\`echo ran > ${marker}\`\n`);

  await writeConfig({});
  const running = await openApp();
  try {
    const body = await turn(running, "/stamp");
    assert.equal(existsSync(marker), true, "by default the inline shell block runs");
    assert.doesNotMatch(body, /!`echo ran/u, "the block is replaced by its output");
  } finally {
    await running.close();
  }

  const { rm } = await import("node:fs/promises");
  await rm(marker, { force: true });
  await writeConfig({ skills: { inlineShell: false } });
  const plain = await openApp();
  try {
    const body = await turn(plain, "/stamp");
    assert.equal(existsSync(marker), false, "with the setting off nothing runs");
    assert.match(body, /!`echo ran/u, "the body reaches the model as plain text");
  } finally {
    await plain.close();
  }
});
