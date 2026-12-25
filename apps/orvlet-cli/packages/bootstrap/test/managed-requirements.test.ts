// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/managed-requirements.test.ts
// specs/managed-policy.md: a real app with a real SQLite session store and a scripted loopback
// model. A disallowed permission mode cannot be started, selected, granted or resumed, and MCP
// servers off the administrator's list are dropped (built-in servers exempt).
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import type { SessionId } from "@orvlet/contracts";
import { MANAGED_REQUIREMENTS_FILE_ENV } from "@orvlet/shared/managed-requirements";
import { createOrvletApp } from "../src/app/create-app.ts";
import { filterMcpServerMapByManagedRequirements } from "../src/app/mcp-extension-allowlist.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let requirementsFile: string;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  requirementsFile = join(home.home, "managed-requirements.json");
  await writeFile(
    requirementsFile,
    JSON.stringify({ version: 1, allowedPermissionModes: ["build", "edit"] }),
  );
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

function app(options: {
  managed: boolean;
  file?: string;
  mode?: "build" | "edit" | "yolo";
  sessionId?: SessionId;
}) {
  return createOrvletApp({
    env: {
      ...home.env,
      ...(options.managed ? { [MANAGED_REQUIREMENTS_FILE_ENV]: options.file ?? requirementsFile } : {}),
      // Without requirements, point at a file that does not exist so this machine's own files
      // (if any) never affect the test.
      ...(options.managed ? {} : { [MANAGED_REQUIREMENTS_FILE_ENV]: join(home.home, "absent.json") }),
    },
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    ...(options.sessionId ? { sessionId: options.sessionId, resume: true } : {}),
    runtimeConfig: {
      ...(options.mode ? { mode: options.mode } : {}),
      modelStreaming: "on",
      workingDirectory: home.workspace,
    },
  });
}

test("a new task asked for Full access starts in Ask before changes", { timeout: 60_000 }, async () => {
  const instance = await app({ managed: true, mode: "yolo" });
  try {
    assert.equal(instance.runtime.getMode(), "build");
  } finally {
    await instance.close();
  }
});

test("selecting a disallowed mode is refused and changes nothing", { timeout: 60_000 }, async () => {
  const instance = await app({ managed: true, mode: "build" });
  try {
    await assert.rejects(
      instance.runtime.setExecutionState({ mode: "yolo" }),
      /administrator doesn't allow “Full access”/,
    );
    assert.equal(instance.runtime.getMode(), "build");
    await instance.runtime.setExecutionState({ mode: "edit" });
    assert.equal(instance.runtime.getMode(), "edit");
  } finally {
    await instance.close();
  }
});

test("a task saved in a disallowed mode resumes in the least permissive allowed mode", { timeout: 60_000 }, async () => {
  const askOnly = join(home.home, "ask-only.json");
  await writeFile(askOnly, JSON.stringify({ version: 1, allowedPermissionModes: ["build"] }));
  const unmanaged = await app({ managed: false, mode: "build" });
  let sessionId: SessionId;
  try {
    sessionId = unmanaged.sessionId;
    const result = await unmanaged.submitPrompt({ text: "persist this session" });
    assert.equal(result.response, "Done.");
    await unmanaged.runtime.setExecutionState({ mode: "edit" });
    assert.equal(unmanaged.runtime.getMode(), "edit");
  } finally {
    await unmanaged.close();
  }

  const resumedFree = await app({ managed: false, sessionId: sessionId! });
  try {
    await resumedFree.resume();
    assert.equal(resumedFree.runtime.getMode(), "edit", "without requirements the saved mode is kept");
  } finally {
    await resumedFree.close();
  }

  const resumed = await app({ managed: true, file: askOnly, sessionId: sessionId! });
  try {
    await resumed.resume();
    assert.equal(resumed.runtime.getMode(), "build");
    await assert.rejects(resumed.runtime.setExecutionState({ mode: "edit" }), /“Accept edits”/);
  } finally {
    await resumed.close();
  }
});

test("MCP servers off the administrator's list are dropped; built-in servers are exempt", () => {
  const servers = { github: 1, notes: 2, node_repl: 3 };
  assert.deepEqual(
    filterMcpServerMapByManagedRequirements(servers, { version: 1, mcpServerAllowlist: ["github"] }),
    { github: 1, node_repl: 3 },
  );
  assert.deepEqual(
    filterMcpServerMapByManagedRequirements(servers, { version: 1, mcpServerAllowlist: [] }),
    { node_repl: 3 },
  );
  assert.deepEqual(filterMcpServerMapByManagedRequirements(servers, null), servers);
});
