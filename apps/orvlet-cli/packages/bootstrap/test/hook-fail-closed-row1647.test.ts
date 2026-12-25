// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/hook-fail-closed-row1647.test.ts
// (loads the built @orvlet/core: build it first after changes).
// specs/hooks.md "Fail-closed hooks" (ledger row 1647): a real app with a real SQLite session
// store, a scripted loopback model and a real PreToolUse command hook (a Node script that hangs
// past its timeout). Set to block on failure, the timed-out guard denies the Bash call, which never
// runs, and the model is told which hook blocked it; the same guard set to allow lets it run.
import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let hangingGuard: string;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
  hangingGuard = join(home.home, "guard.cjs");
  // Reads its input, then never answers: the hook's 1-second timeout ends it.
  await writeFile(hangingGuard, `require("node:fs").readFileSync(0); setInterval(() => {}, 1000);\n`);
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

async function createApp(onFailure: "allow" | "block") {
  return createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    // A session with nobody to ask never has Full access, so these runs need an approver.
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    runtimeConfig: {
      modelStreaming: "on",
      workingDirectory: home.workspace,
      mode: "yolo",
      hooks: {
        enabled: true,
        timeoutMs: 20_000,
        maxOutputBytes: 32_768,
        events: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                {
                  type: "command",
                  command: `"${process.execPath}" "${hangingGuard}"`,
                  statusMessage: "Release guard",
                  timeoutMs: 1_000,
                  onFailure,
                },
              ],
            },
          ],
        },
      },
    } as never,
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

test("a timed-out guard set to block denies the Bash call and names the hook", { timeout: 90_000 }, async () => {
  const marker = join(home.workspace, "blocked-marker.txt");
  const app = await createApp("block");
  try {
    const start = model.turnRequests.length;
    model.script.push(
      {
        toolCall: {
          id: "call_block",
          name: "Bash",
          arguments: { command: `echo ran > "${marker}"`, description: "Write a marker" },
        },
      },
      { text: ["The guard stopped it."] },
    );
    const result = await app.submitPrompt({ text: "write the marker" });
    assert.equal(result.response, "The guard stopped it.");
    assert.equal(await exists(marker), false, "the denied command never ran");
    const afterTool = requestText(start + 1);
    assert.match(
      afterTool,
      /Hook \\?"Release guard\\?" timed out and is set to block on failure/u,
      `the model is told which hook blocked the call: ${afterTool.slice(-1200)}`,
    );
  } finally {
    await app.close();
  }
});

test("the same guard set to allow lets the Bash call run", { timeout: 90_000 }, async () => {
  const marker = join(home.workspace, "allowed-marker.txt");
  const app = await createApp("allow");
  try {
    const start = model.turnRequests.length;
    model.script.push(
      {
        toolCall: {
          id: "call_allow",
          name: "Bash",
          arguments: { command: `echo ran > "${marker}"`, description: "Write a marker" },
        },
      },
      { text: ["It ran."] },
    );
    const result = await app.submitPrompt({ text: "write the marker again" });
    assert.equal(result.response, "It ran.");
    assert.equal(await exists(marker), true, "the command ran after the guard timed out");
    assert.doesNotMatch(requestText(start + 1), /set to block on failure/u);
  } finally {
    await app.close();
  }
});
