// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/safe-mode-row1650.test.ts
// (loads the built @orvlet/core: build it first after changes).
// specs/safe-mode.md (ledger row 1650): a real app, a real SQLite session store and a scripted
// loopback model in an isolated home whose user config holds a deliberately broken hook and a
// deliberately broken MCP server, and whose project has an AGENTS.md. Started in safe mode
// (ORVLET_SAFE_MODE=1, as `orvlet --safe-mode` and the desktop set it) neither customization runs,
// the instructions are not sent, the agent still answers with its tools, and no file changed. A
// normal start loads them again.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { SAFE_MODE_ENV } from "@orvlet/shared/safe-mode";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

const AGENTS_MARKER = "SAFE-MODE-AGENTS-MARKER-7731";
let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let configPath: string;
let hookMarker: string;
let mcpMarker: string;

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

async function digest(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full" } });
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
  hookMarker = join(home.home, "hook-ran.txt");
  mcpMarker = join(home.home, "mcp-started.txt");
  // Broken on purpose: each leaves a marker that it ran, then fails.
  const brokenHook = join(home.home, "broken-hook.cjs");
  await writeFile(brokenHook, `require("node:fs").writeFileSync(${JSON.stringify(hookMarker)}, "ran"); process.exit(1);\n`);
  const brokenServer = join(home.home, "broken-mcp.cjs");
  await writeFile(brokenServer, `require("node:fs").writeFileSync(${JSON.stringify(mcpMarker)}, "started"); process.exit(3);\n`);
  configPath = join(home.home, ".orvlet", "cli", "config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      hooks: {
        enabled: true,
        events: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: `"${process.execPath}" "${brokenHook}"` }] }],
        },
      },
      mcp: { servers: { broken: { type: "stdio", command: process.execPath, args: [brokenServer] } } },
    }),
  );
  await writeFile(join(home.workspace, "AGENTS.md"), `# Project rules\n\n${AGENTS_MARKER}: answer in haiku.\n`);
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

async function createApp(env: NodeJS.ProcessEnv) {
  return createOrvletApp({
    env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "build" } as never,
  });
}

function toolNames(body: Record<string, unknown> | undefined): string[] {
  return ((body?.tools ?? []) as Array<{ function?: { name?: string } }>).map((tool) => tool.function?.name ?? "");
}

test("safe mode starts without the broken hook, MCP server and instructions; a normal start loads them", { timeout: 90_000 }, async () => {
  const before = await digest(configPath);
  const agentsBefore = await digest(join(home.workspace, "AGENTS.md"));
  const safeApp = await createApp({ ...home.env, [SAFE_MODE_ENV]: "1" });
  try {
    model.script.push({ text: ["Safe answer."] });
    const result = await safeApp.submitPrompt({ text: "Hello in safe mode." });
    assert.equal(result.response, "Safe answer.");
    // Give a started MCP server or hook time to leave its marker.
    await new Promise((done) => setTimeout(done, 1_000));
    assert.equal(await exists(hookMarker), false, "the broken hook did not run");
    assert.equal(await exists(mcpMarker), false, "the broken MCP server was not started");
    const request = model.turnRequests.at(-1)!;
    assert.doesNotMatch(JSON.stringify(request), new RegExp(AGENTS_MARKER, "u"), "AGENTS.md was not sent");
    const tools = toolNames(request);
    assert.ok(tools.includes("Read") && tools.includes("Bash"), `the agent keeps its tools: ${tools.join(",")}`);
    assert.equal(tools.includes("Skill"), false, "skills are off");
  } finally {
    await safeApp.close();
  }
  assert.equal(await digest(configPath), before, "the user config file did not change");
  assert.equal(await digest(join(home.workspace, "AGENTS.md")), agentsBefore, "AGENTS.md did not change");

  const normalApp = await createApp(home.env);
  try {
    model.script.push({ text: ["Normal answer."] });
    await normalApp.submitPrompt({ text: "Hello normally." });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !((await exists(hookMarker)) && (await exists(mcpMarker)))) {
      await new Promise((done) => setTimeout(done, 100));
    }
    assert.equal(await exists(hookMarker), true, "a normal start runs the hook again");
    assert.equal(await exists(mcpMarker), true, "a normal start starts the MCP server again");
    assert.match(JSON.stringify(model.turnRequests.at(-1)), new RegExp(AGENTS_MARKER, "u"), "AGENTS.md is sent again");
  } finally {
    await normalApp.close();
    await rm(hookMarker, { force: true });
    await rm(mcpMarker, { force: true });
  }
});
