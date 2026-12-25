// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/engine-build-tool-row1627.test.ts
// (loads the built @orvlet/core: build it first after changes).
// Row 1627 (specs/agent-built-inference-engines.md, "Local Host service, window and agent tool"): a
// real app with a real session store and a scripted loopback model offers EngineBuild when an
// engine-build port is present and passes the Host's answer back to the model.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { EngineBuildPort } from "@orvlet/contracts";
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

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 131_072, promptProfile: "full" } });
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

test("EngineBuild is offered with an engine-build port and its answer reaches the model", { timeout: 90_000 }, async () => {
  const calls: unknown[] = [];
  const engineBuildPort: EngineBuildPort = {
    async request(input) {
      calls.push({ agentName: input.agentName, request: input.request });
      return "Engine-build runs of this workspace:\n- run-abc (active) /models/qwen, 1 candidate(s)";
    },
  };
  const app = await createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    engineBuildPort,
    // A session with nobody to ask never has Full access, so the tool needs an approver.
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "yolo" } as never,
  });
  try {
    const start = model.turnRequests.length;
    model.script.push({ toolCall: { id: "call_eb", name: "EngineBuild", arguments: { action: "status" } } }, { text: ["Listed."] });
    const result = await app.submitPrompt({ text: "list the engine builds" });
    assert.equal(result.response, "Listed.");
    const offered = JSON.stringify((model.turnRequests[start] as { tools?: unknown })?.tools ?? []);
    const names = [...offered.matchAll(/"name":"([A-Za-z_]+)"/gu)].map((match) => match[1]);
    // Since the tool-search deferral of specialised built-in families (2026-10-24,
    // specs/provider-neutral-models.md "Tool search"), a Full-profile step may carry EngineBuild
    // in ToolSearch's index instead of as a direct schema; either way it is available with an
    // engine-build port and callable by exact name (proven by the port call below).
    assert.ok(
      names.includes("EngineBuild") || offered.includes("EngineBuild"),
      `the first request offers or indexes EngineBuild: ${names.join(",")}`,
    );
    assert.equal(calls.length, 1);
    assert.match(JSON.stringify(model.turnRequests[start + 1] ?? {}), /run-abc \(active\)/u);
  } finally {
    await app.close();
  }
});
