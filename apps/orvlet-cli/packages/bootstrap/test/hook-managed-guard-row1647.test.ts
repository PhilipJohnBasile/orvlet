// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/hook-managed-guard-row1647.test.ts
// (loads the built @orvlet/core, @orvlet/adapters and @orvlet/shared: build them first after changes).
// specs/managed-policy.md "Managed hooks" (ledger row 1647): a minimal administrator-managed policy
// file (managed-requirements.json) declares a PreToolUse guard for Bash without `onFailure`. A real
// app with a real SQLite session store, a scripted loopback model and a real command hook (a Node
// script that hangs past its timeout) shows that the guard fails closed by default: the Bash call
// is denied and never runs, even though the user's own hooks are off. The administrator's explicit
// `onFailure: "allow"` lets the call run, and an absent policy file runs no guard at all.
import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { MANAGED_REQUIREMENTS_FILE_ENV } from "@orvlet/shared/managed-requirements";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let hangingGuard: string;
let policyFile: string;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
  hangingGuard = join(home.home, "guard.cjs");
  policyFile = join(home.home, "managed-requirements.json");
  // Reads its input, then never answers: the hook's 1-second timeout ends it.
  await writeFile(hangingGuard, `require("node:fs").readFileSync(0); setInterval(() => {}, 1000);\n`);
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

/** The minimal administrator policy: one PreToolUse guard for Bash, `onFailure` only when given. */
async function writePolicy(onFailure?: "allow" | "block"): Promise<void> {
  const guard = {
    type: "command",
    command: `"${process.execPath}" "${hangingGuard}"`,
    statusMessage: "Company release guard",
    timeoutMs: 1_000,
    ...(onFailure ? { onFailure } : {}),
  };
  await writeFile(
    policyFile,
    JSON.stringify({ version: 1, hooks: { events: { PreToolUse: [{ matcher: "Bash", hooks: [guard] }] } } }, null, 2),
  );
}

function env(managed: boolean): NodeJS.ProcessEnv {
  return { ...home.env, [MANAGED_REQUIREMENTS_FILE_ENV]: managed ? policyFile : join(home.home, "absent.json") };
}

async function createApp(managed: boolean) {
  // No runtime hook configuration and no user hooks file: the user's own hooks are off.
  return createOrvletApp({
    env: env(managed),
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    // A session with nobody to ask never has Full access, so these runs need an approver.
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "yolo" } as never,
  });
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

function requestText(index: number): string {
  return JSON.stringify(model.turnRequests[index] ?? {});
}

async function runBash(app: Awaited<ReturnType<typeof createApp>>, id: string, marker: string, reply: string) {
  const start = model.turnRequests.length;
  model.script.push(
    { toolCall: { id, name: "Bash", arguments: { command: `echo ran > "${marker}"`, description: "Write a marker" } } },
    { text: [reply] },
  );
  const result = await app.submitPrompt({ text: `write ${id}` });
  return { response: result.response, afterTool: requestText(start + 1) };
}

test("the configuration carries the administrator's guard with onFailure block by default", async () => {
  await writePolicy();
  const config = createConfig({ env: env(true), workingDirectory: home.workspace }).config;
  assert.equal(config.hooks.enabled, false, "the user's own hooks stay off");
  const guard = config.hooks.managed?.events.PreToolUse?.[0]?.hooks[0];
  assert.equal(config.hooks.managed?.path, policyFile);
  assert.equal(guard?.onFailure, "block");
  assert.deepEqual(guard?.source, { kind: "managed", path: policyFile });
  await writePolicy("allow");
  const allowed = createConfig({ env: env(true), workingDirectory: home.workspace }).config;
  assert.equal(allowed.hooks.managed?.events.PreToolUse?.[0]?.hooks[0]?.onFailure, "allow");
  assert.equal(createConfig({ env: env(false), workingDirectory: home.workspace }).config.hooks.managed, undefined);
});

test("a managed guard without onFailure fails closed: the timed-out guard denies the Bash call", { timeout: 90_000 }, async () => {
  await writePolicy();
  const marker = join(home.workspace, "managed-blocked-marker.txt");
  const app = await createApp(true);
  try {
    const { response, afterTool } = await runBash(app, "call_managed_block", marker, "The administrator's guard stopped it.");
    assert.equal(response, "The administrator's guard stopped it.");
    assert.equal(await exists(marker), false, "the denied command never ran");
    assert.match(
      afterTool,
      /Hook \\?"Company release guard\\?" timed out and is set to block on failure/u,
      `the model is told which hook blocked the call: ${afterTool.slice(-1200)}`,
    );
  } finally {
    await app.close();
  }
});

test("the administrator's explicit onFailure allow lets the Bash call run", { timeout: 90_000 }, async () => {
  await writePolicy("allow");
  const marker = join(home.workspace, "managed-allowed-marker.txt");
  const app = await createApp(true);
  try {
    const { response, afterTool } = await runBash(app, "call_managed_allow", marker, "It ran.");
    assert.equal(response, "It ran.");
    assert.equal(await exists(marker), true, "the command ran after the guard timed out");
    assert.doesNotMatch(afterTool, /set to block on failure/u);
  } finally {
    await app.close();
  }
});

test("without a policy file no guard runs", { timeout: 90_000 }, async () => {
  const marker = join(home.workspace, "unmanaged-marker.txt");
  const app = await createApp(false);
  try {
    const { response } = await runBash(app, "call_unmanaged", marker, "Done.");
    assert.equal(response, "Done.");
    assert.equal(await exists(marker), true);
  } finally {
    await app.close();
  }
});
