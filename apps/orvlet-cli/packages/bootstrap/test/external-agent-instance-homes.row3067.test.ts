// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/external-agent-instance-homes.row3067.test.ts
// Rows 3066 and 3067: three Codex instances (two share a home through a shadow home, one has a separate home) run through the
// real runtime. `codex-acp` on PATH is the fake ACP agent; its wrapper records the CODEX_HOME it was started with.
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, readFile, readlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import type { SessionId } from "@orvlet/contracts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import type { OrvletApp } from "../src/app/types.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { startScriptedModel, type ScriptedModel } from "./v4-host-harness.ts";

const FAKE_AGENT = fileURLToPath(new URL("../../adapters/test/fixtures/fake-acp-agent.mjs", import.meta.url));
let home: AcpHome;
let model: ScriptedModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let started: string;
let shared: string;
let separate: string;
let shadow: string;

before(async () => {
  model = await startScriptedModel(() => ({ text: "Done." }));
  home = await createAcpHome(model.port);
  started = join(home.home, "started-homes.log");
  shared = join(home.home, "codex-shared");
  separate = join(home.home, "codex-separate");
  shadow = join(home.home, "codex-shadow");
  await mkdir(join(shared, "sessions"), { recursive: true });
  await mkdir(separate, { recursive: true });
  await writeFile(join(shared, "config.toml"), "# shared\n");
  await writeFile(join(shared, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-shared" }));
  const bin = join(home.home, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "codex-acp"), `#!/bin/sh\necho "$CODEX_HOME|$*" >> "${started}"\nexec "${process.execPath}" "${FAKE_AGENT}"\n`);
  await chmod(join(bin, "codex-acp"), 0o755);
  home.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
  await writeFile(
    join(home.home, ".orvlet", "cli", "external-agents.json"),
    JSON.stringify({
      version: 1,
      agents: [
        { id: "codex-a", title: "Codex A", instanceOf: "codex", environment: { CODEX_HOME: shared } },
        { id: "codex-shadow", title: "Codex shadow", instanceOf: "codex", sharedHome: shared, environment: { CODEX_HOME: shadow } },
        { id: "codex-separate", title: "Codex separate", instanceOf: "codex", environment: { CODEX_HOME: separate } },
      ],
    }),
  );
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

const createApp = (sessionId?: SessionId): Promise<OrvletApp> =>
  createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    ...(sessionId ? { sessionId, resume: true } : {}),
    runtimeConfig: { mode: "build", modelStreaming: "on", workingDirectory: home.workspace },
  });

test("a task moves between instances of one shared home, and is refused for a separate home", { timeout: 90_000 }, async () => {
  const app = await createApp();
  await app.switchExternalAgent!({ agentId: "codex-a", useWorktree: false });
  await app.submitPrompt({ text: "hello" });
  // A separate CODEX_HOME holds other sessions: the task cannot continue there, and nothing changes.
  await assert.rejects(app.switchExternalAgent!({ agentId: "codex-separate", useWorktree: false }), /different folder from Codex A/);
  assert.equal(app.externalAgent?.agentId, "codex-a");
  // The shadow instance keeps its threads in the shared home, so the same task continues there.
  await app.switchExternalAgent!({ agentId: "codex-shadow", useWorktree: false });
  assert.equal(app.externalAgent?.agentId, "codex-shadow");
  await app.submitPrompt({ text: "hello again" });
  const homes = (await readFile(started, "utf8")).trim().split("\n").map((line) => line.split("|")[0]);
  assert.deepEqual(homes, [shared, shadow], "each instance's agent started with its own CODEX_HOME");
  assert.equal(await readlink(join(shadow, "config.toml")), join(shared, "config.toml"));
  assert.equal(await readlink(join(shadow, "sessions")), join(shared, "sessions"));
  await assert.rejects(lstat(join(shadow, "auth.json")), "the shared login is not copied into the shadow home");
  assert.equal(JSON.parse(await readFile(join(shared, "auth.json"), "utf8")).OPENAI_API_KEY, "sk-shared");
  await app.close();
});
