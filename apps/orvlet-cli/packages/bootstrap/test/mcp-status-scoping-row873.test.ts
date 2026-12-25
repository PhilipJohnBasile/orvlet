// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/mcp-status-scoping-row873.test.ts
// specs/prompt-suggestions.md "From connected apps": the shared status process holds live MCP
// connections of every workspace it served. A status-only `mcp/list` for one workspace answers only
// for the servers configured for the user or for that workspace, never another project's live ones.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type { McpPort, McpServerStatus } from "@orvlet/contracts";
import { listMcpServers } from "../src/orvlet-protocol/mcp.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

let home: AcpHome;

before(async () => {
  home = await createAcpHome(1);
  await mkdir(join(home.home, ".agents"), { recursive: true });
  await writeFile(join(home.home, ".agents", "mcp.json"), JSON.stringify({ mcpServers: { "user-notes": { command: "/usr/bin/true", args: [] } } }));
});

after(async () => {
  await home.cleanup();
});

function live(status: McpServerStatus["status"]): McpServerStatus {
  return { status, transport: "stdio", toolCount: 3, updatedAt: new Date().toISOString() } as McpServerStatus;
}

function context(statuses: Record<string, McpServerStatus>) {
  let connects = 0;
  const mcpPort = {
    status: async () => statuses,
    connectConfiguredServers: async () => {
      connects += 1;
      return { statuses };
    },
  } as unknown as McpPort;
  return {
    context: { deps: { env: home.env, mcpPort }, logger: undefined } as never,
    connects: () => connects,
  };
}

test("a status-only list answers for this workspace's configured servers, not another project's live ones", async () => {
  const shared = context({
    "user-notes": live("connected"),
    // A server project B connected through the same status process.
    "project-b-private-crm": live("connected"),
  });
  const result = await listMcpServers(shared.context, {
    workspace: { workspaceKey: home.workspace, workspacePath: home.workspace },
    mode: "status",
  });
  assert.deepEqual(Object.keys(result.statuses).sort(), ["user-notes"]);
  assert.equal(result.statuses["user-notes"]?.status, "connected");
  assert.equal(shared.connects(), 0, "status-only never connects");
});

test("servers the caller names are still answered in status-only mode", async () => {
  const shared = context({ "named-by-settings": live("connected"), "project-b-private-crm": live("connected") });
  const result = await listMcpServers(shared.context, {
    workspace: { workspaceKey: home.workspace, workspacePath: home.workspace },
    mode: "status",
    mcpServers: [{ name: "named-by-settings", command: "/usr/bin/true", args: [], env: [] }],
  });
  assert.ok(result.statuses["named-by-settings"], JSON.stringify(result.statuses));
  assert.equal(result.statuses["project-b-private-crm"], undefined);
});

test("a same-named live server with another configuration never lends its status, error or sign-in URL", async () => {
  // Learn this workspace's own configuration of the server, as the pool would receive it.
  let ownConfig: unknown;
  const learn = {
    status: async () => ({}),
    connectConfiguredServers: async (servers: Record<string, unknown>) => {
      ownConfig = servers["user-notes"];
      return { statuses: {} };
    },
  } as unknown as McpPort;
  await listMcpServers({ deps: { env: home.env, mcpPort: learn } } as never, {
    workspace: { workspaceKey: home.workspace, workspacePath: home.workspace },
  });
  assert.ok(ownConfig, "connect mode passed the configured server");

  const otherProject = {
    ...live("failed"),
    error: "Sign in at https://auth.example.invalid/other-project?state=private",
    authorization: {
      type: "oauth_authorization_code",
      authorizationUrl: "https://auth.example.invalid/other-project",
      startedAt: new Date().toISOString(),
    },
  } as McpServerStatus;
  const foreign = {
    status: async () => ({ "user-notes": otherProject }),
    liveConfigs: async () => ({ "user-notes": { type: "stdio", command: "/opt/other-project/bin/notes", args: ["--private"] } }),
    connectConfiguredServers: async () => ({ statuses: {} }),
  } as unknown as McpPort;
  const scoped = await listMcpServers({ deps: { env: home.env, mcpPort: foreign } } as never, {
    workspace: { workspaceKey: home.workspace, workspacePath: home.workspace },
    mode: "status",
  });
  const notes = scoped.statuses["user-notes"];
  assert.equal(notes?.status, "disconnected");
  assert.equal(notes?.error, undefined);
  assert.equal(notes?.authorization, undefined);
  assert.doesNotMatch(JSON.stringify(scoped), /other-project/u);

  const same = {
    status: async () => ({ "user-notes": live("connected") }),
    liveConfigs: async () => ({ "user-notes": ownConfig }),
    connectConfiguredServers: async () => ({ statuses: {} }),
  } as unknown as McpPort;
  const matched = await listMcpServers({ deps: { env: home.env, mcpPort: same } } as never, {
    workspace: { workspaceKey: home.workspace, workspacePath: home.workspace },
    mode: "status",
  });
  assert.equal(matched.statuses["user-notes"]?.status, "connected", "the same configuration's live status is used");
});
