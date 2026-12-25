// Row 3100: the per-agent setting is read from external-agents.json (off when absent) and becomes a
// scoped stdio server for `session/new`, with the agent's label and bridge file.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/external-agent-mcp-server.row3100.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readExternalAgentMcpTools } from "@orvlet/shared/external-agents-node";
import { externalAgentMcpToolsFor } from "@orvlet/shared/external-agents";
import { buildExternalAgentMcpServer } from "../src/app/external-agent-mcp-server.ts";

async function home(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3100-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, ".orvlet", "cli"), { recursive: true });
  return dir;
}

test("the setting is off when the file or the agent entry is absent", async (t) => {
  const dir = await home(t);
  assert.deepEqual(await readExternalAgentMcpTools({ HOME: dir }), {});
  const server = buildExternalAgentMcpServer({
    title: "Fake Agent",
    tools: externalAgentMcpToolsFor({}, "fake"),
    env: { ORVLET_MCP_BRIDGE_FILE: "/tmp/bridge.json" },
    execPath: "/usr/bin/node",
    scriptPath: "/orvlet/dist/orvlet.cjs",
    isElectron: false,
  });
  assert.equal(server, undefined);
});

test("selected tools become a labelled scoped server with the bridge file in its environment", async (t) => {
  const dir = await home(t);
  await writeFile(
    join(dir, ".orvlet", "cli", "external-agents.json"),
    JSON.stringify({
      version: 1,
      agents: [],
      mcpTools: { "claude-code": ["list_workspaces", "get_task"] },
    }),
  );
  const tools = externalAgentMcpToolsFor(await readExternalAgentMcpTools({ HOME: dir }), "claude-code");
  const server = buildExternalAgentMcpServer({
    title: "Claude Code",
    tools,
    env: { ORVLET_MCP_BRIDGE_FILE: "/tmp/bridge.json" },
    execPath: "/usr/bin/node",
    scriptPath: "/orvlet/dist/orvlet.cjs",
    isElectron: false,
  });
  assert.ok(server);
  assert.equal(server.name, "orvlet");
  assert.equal(server.command, "/usr/bin/node");
  assert.deepEqual(server.args, [
    "/orvlet/dist/orvlet.cjs",
    "mcp",
    "serve",
    "--tools",
    "list_workspaces,get_task",
    "--label",
    "Claude Code",
    "--bridge-file",
    "/tmp/bridge.json",
  ]);
  assert.deepEqual(server.env, [{ name: "ORVLET_MCP_BRIDGE_FILE", value: "/tmp/bridge.json" }]);
});

test("an Electron agent runs the server as Node", () => {
  const server = buildExternalAgentMcpServer({
    title: "Agent",
    tools: ["get_task"],
    env: { ORVLET_MCP_BRIDGE_FILE: "/tmp/bridge.json" },
    execPath: "/Applications/Orvlet.app/Contents/MacOS/Orvlet",
    scriptPath: "/Applications/Orvlet.app/Contents/Resources/orvlet/orvlet.cjs",
    isElectron: true,
  });
  assert.deepEqual(server?.env, [
    { name: "ORVLET_MCP_BRIDGE_FILE", value: "/tmp/bridge.json" },
    { name: "ELECTRON_RUN_AS_NODE", value: "1" },
  ]);
});
