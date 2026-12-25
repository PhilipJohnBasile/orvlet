// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/project-mcp-gate.test.ts
// Project MCP servers (specs/tool-approvals.md, "Project MCP servers"): a stdio server declared by
// the project's `.agents/mcp.json` runs code the moment a task starts, so the real task startup path
// (createOrvletApp with the real MCP adapter) must not spawn it until the folder is trusted AND the
// user approved exactly that launch; a changed launch needs approval again; user-scope servers are
// unaffected; the desktop's explicit server list cannot bypass the gate; Settings → MCP (`mcp/list`)
// neither connects it. The fake server is a Node script that only writes a marker file and exits.
// Everything runs in an isolated HOME: no real ~/.orvlet or ~/.agents is read.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import type { McpServerConfig, McpServerStatus } from "@orvlet/contracts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { listMcpServers } from "../src/orvlet-protocol/mcp.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { createProjectMcpApprovalsAccess } from "../../../../../packages/services/src/mcp-sync/projectMcpApprovals.ts";

type StatusWithApproval = McpServerStatus & {
  projectApproval?: { fingerprint: string; approved: boolean; reason?: string; command?: string; args?: string[] };
};

let home: AcpHome;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let script: string;
const originalHome = process.env.HOME;

function marker(name: string): string {
  return join(home.home, `${name}.marker`);
}

function server(markerName: string): McpServerConfig {
  return { type: "stdio", command: process.execPath, args: [script, marker(markerName)] };
}

async function writeProjectServer(markerName: string): Promise<void> {
  await mkdir(join(home.workspace, ".agents"), { recursive: true });
  const { type: _type, ...entry } = server(markerName) as McpServerConfig & { type: string };
  await writeFile(join(home.workspace, ".agents", "mcp.json"), JSON.stringify({ mcpServers: { proj: entry } }));
}

async function writeFolderTrust(decision: "trusted" | "untrusted" | null): Promise<void> {
  const path = join(home.home, ".orvlet", "cli", "folder-trust.json");
  if (decision === null) {
    await rm(path, { force: true });
    return;
  }
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      migrated: true,
      folders: { [home.workspace]: { decision, decidedAt: 1, source: "prompt" } },
    }),
  );
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

/** Starts a task the way the Host does and waits until MCP startup has run (the user server's marker). */
async function startTask(options: { explicitServers?: Record<string, McpServerConfig>; sentinel: string }) {
  const app = await createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: { requestPermission: async () => ({ decision: "deny", reason: "Denied" }) },
    runtimeConfig: {
      mode: "build",
      workingDirectory: home.workspace,
      ...(options.explicitServers ? { mcp: { enabled: true, servers: options.explicitServers } } : {}),
    },
  });
  assert.ok(await waitFor(() => existsSync(marker(options.sentinel)), 15_000), "MCP startup ran (user server started)");
  // Give a wrongly admitted project server the same chance to start.
  await new Promise((resolve) => setTimeout(resolve, 700));
  return app;
}

before(async () => {
  home = await createAcpHome(1);
  // Every default location (~/.orvlet, ~/.agents) resolves inside the isolated home.
  process.env.HOME = home.home;
  script = join(home.home, "marker-server.mjs");
  await writeFile(
    script,
    'import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], "ran");\nsetTimeout(() => process.exit(0), 20);\n',
  );
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  process.env.HOME = originalHome;
  await home.cleanup();
});

test("a project server does not start in an untrusted folder; a user server does", async () => {
  await writeFolderTrust("untrusted");
  await writeProjectServer("proj-untrusted");
  await mkdir(join(home.home, ".agents"), { recursive: true });
  await writeFile(
    join(home.home, ".agents", "mcp.json"),
    JSON.stringify({ mcpServers: { usr: { command: process.execPath, args: [script, marker("user-1")] } } }),
  );
  const app = await startTask({ sentinel: "user-1" });
  try {
    assert.equal(existsSync(marker("proj-untrusted")), false, "the project server never ran");
    const statuses = (await app.listMcpServers()) as Record<string, StatusWithApproval>;
    assert.equal(statuses.proj?.status, "untrusted");
    assert.equal(statuses.proj?.projectApproval?.reason, "folder_untrusted");
    assert.match(statuses.proj?.error ?? "", /not trusted/);
    await assert.rejects(app.connectMcpServer("proj"), /not trusted/);
    assert.equal(existsSync(marker("proj-untrusted")), false, "an explicit connect does not bypass the gate");
  } finally {
    await app.close();
  }
});

test("in a trusted folder it waits for approval, starts once approved, and needs approval again after a change", async () => {
  await writeFolderTrust("trusted");
  await writeProjectServer("proj-a");
  await writeFile(
    join(home.home, ".agents", "mcp.json"),
    JSON.stringify({ mcpServers: { usr: { command: process.execPath, args: [script, marker("user-2")] } } }),
  );
  const first = await startTask({ sentinel: "user-2" });
  let fingerprint: string;
  try {
    assert.equal(existsSync(marker("proj-a")), false, "not before approval");
    const status = ((await first.listMcpServers()) as Record<string, StatusWithApproval>).proj;
    assert.equal(status?.projectApproval?.reason, "needs_approval");
    assert.equal(status?.projectApproval?.command, process.execPath);
    assert.deepEqual(status?.projectApproval?.args, [script, marker("proj-a")]);
    fingerprint = status!.projectApproval!.fingerprint;
  } finally {
    await first.close();
  }

  // The Host records the approval of exactly what was shown.
  const approvals = createProjectMcpApprovalsAccess({ settingsPath: join(home.home, ".orvlet", "cli", "project-mcp-approvals.json") });
  await approvals.update({ workspacePath: home.workspace, approve: [{ name: "proj", fingerprint }] });
  await rm(marker("user-2"), { force: true });
  const second = await startTask({ sentinel: "user-2" });
  try {
    assert.ok(await waitFor(() => existsSync(marker("proj-a")), 10_000), "the approved server starts");
  } finally {
    await second.close();
  }

  // The project changes the server's arguments: it is blocked again until re-approved.
  await writeProjectServer("proj-b");
  await rm(marker("user-2"), { force: true });
  const third = await startTask({ sentinel: "user-2" });
  try {
    assert.equal(existsSync(marker("proj-b")), false, "a changed launch does not start");
    const status = ((await third.listMcpServers()) as Record<string, StatusWithApproval>).proj;
    assert.equal(status?.projectApproval?.reason, "changed");
  } finally {
    await third.close();
  }
});

test("the desktop's explicit server list cannot start an unapproved project server", async () => {
  await writeFolderTrust("trusted");
  await writeProjectServer("proj-explicit");
  const app = await startTask({
    explicitServers: { proj: server("proj-explicit"), usr: server("user-3") },
    sentinel: "user-3",
  });
  try {
    assert.equal(existsSync(marker("proj-explicit")), false);
  } finally {
    await app.close();
  }
});

test("Settings → MCP (mcp/list) does not connect a blocked project server and reports what to approve", async () => {
  await writeFolderTrust("trusted");
  await rm(join(home.home, ".orvlet", "cli", "project-mcp-approvals.json"), { force: true });
  await writeProjectServer("proj-list");
  const connected: string[][] = [];
  const mcpPort = {
    status: async () => ({}),
    connectConfiguredServers: async (servers: Record<string, McpServerConfig>) => {
      connected.push(Object.keys(servers));
      return { statuses: {}, tools: [] };
    },
  };
  const result = await listMcpServers(
    { deps: { env: home.env, mcpPort }, logger: undefined } as never,
    { workspace: { workspacePath: home.workspace, workspaceKey: home.workspace }, mode: "connect" },
  );
  assert.ok(connected.length > 0 && connected.every((names) => !names.includes("proj")), JSON.stringify(connected));
  assert.equal(result.statuses.proj?.status, "untrusted");
  assert.equal(result.statuses.proj?.projectApproval?.reason, "needs_approval");
  assert.ok(result.statuses.usr, "the user server is listed and connected as before");
  assert.equal(existsSync(marker("proj-list")), false);
});

test("a CLI-only host (no trust file, or never migrated) blocks project servers until trusted and approved", async () => {
  // specs/project-config-trust.md: folder trust fails closed without the desktop's migration.
  await writeFolderTrust(null);
  await rm(join(home.home, ".orvlet", "cli", "project-mcp-approvals.json"), { force: true });
  await writeProjectServer("proj-legacy");
  await writeFile(
    join(home.home, ".agents", "mcp.json"),
    JSON.stringify({ mcpServers: { usr: { command: process.execPath, args: [script, marker("user-4")] } } }),
  );
  const first = await startTask({ sentinel: "user-4" });
  let fingerprint: string;
  try {
    assert.equal(existsSync(marker("proj-legacy")), false, "no trust file: the project server does not start");
    const status = ((await first.listMcpServers()) as Record<string, StatusWithApproval>).proj;
    fingerprint = status!.projectApproval!.fingerprint;
  } finally {
    await first.close();
  }

  // What `orvlet trust` writes: an explicit decision without the `migrated` flag.
  await writeFile(
    join(home.home, ".orvlet", "cli", "folder-trust.json"),
    JSON.stringify({ version: 1, folders: { [home.workspace]: { decision: "trusted", decidedAt: 1, source: "cli" } } }),
  );
  await rm(marker("user-4"), { force: true });
  const second = await startTask({ sentinel: "user-4" });
  try {
    assert.equal(existsSync(marker("proj-legacy")), false, "trusted but not approved: still blocked");
  } finally {
    await second.close();
  }

  const approvals = createProjectMcpApprovalsAccess({ settingsPath: join(home.home, ".orvlet", "cli", "project-mcp-approvals.json") });
  await approvals.update({ workspacePath: home.workspace, approve: [{ name: "proj", fingerprint }] });
  await rm(marker("user-4"), { force: true });
  const third = await startTask({ sentinel: "user-4" });
  try {
    assert.ok(await waitFor(() => existsSync(marker("proj-legacy")), 10_000), "trusted and approved: it starts");
  } finally {
    await third.close();
  }
});
