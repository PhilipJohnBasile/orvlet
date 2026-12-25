// Row 3100: a scoped Orvlet MCP server is passed to a real ACP session, offers only the agent's
// selected tools, labels bridge calls with the agent and works unchanged when the switch is off.
// The fake ACP agent connects to the real `orvlet mcp serve` process over stdio; the bridge is a
// real Unix socket double.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/external-agent-mcp-bridge.row3100.test.ts
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildExternalAgentMcpServer } from "../../bootstrap/src/app/external-agent-mcp-server.ts";
import { resolveExternalAgentForApp } from "../../bootstrap/src/app/external-agent-binding.ts";
import { AcpAgentConnection } from "../src/external-agent/acp-connection.ts";

const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
const CLI_DIST = fileURLToPath(new URL("../../cli/dist/orvlet.cjs", import.meta.url));

function textOf(updates: Array<{ type: string; text?: string }>): string {
  return updates.filter((update) => update.type === "text").map((update) => update.text ?? "").join(" ");
}

async function bridgeFixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3100-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = randomBytes(32).toString("base64url");
  const socketPath = join(dir, "bridge.sock");
  const bridgeFile = join(dir, "bridge.json");
  const hellos: Array<{ name?: string; version?: string }> = [];
  const bridge: NetServer = createServer((socket: Socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (line.type === "hello") {
          hellos.push(line.client);
          socket.write(`${JSON.stringify({ type: "welcome", version: 1, host: { name: "Orvlet", version: "test" } })}\n`);
          continue;
        }
        const result =
          line.method === "capabilities"
            ? { knowledgeSearch: false }
            : line.method === "workspaces.list"
              ? { workspaces: [{ name: "app", workspace: "/work/app", remote: false, noProject: false }] }
              : undefined;
        socket.write(
          result === undefined
            ? `${JSON.stringify({ type: "response", id: line.id, ok: false, error: { code: "not_found", message: "no" } })}\n`
            : `${JSON.stringify({ type: "response", id: line.id, ok: true, result })}\n`,
        );
      }
    });
  });
  await new Promise<void>((resolve) => bridge.listen(socketPath, resolve));
  await writeFile(bridgeFile, JSON.stringify({ version: 1, socketPath, token, pid: process.pid }), { mode: 0o600 });
  t.after(() => new Promise<void>((resolve) => bridge.close(() => resolve())));
  return { dir, bridgeFile, hellos };
}

async function startAgent(t: test.TestContext, dir: string, mcpServers: unknown[]) {
  const log = join(dir, "agent.log");
  const connection = await AcpAgentConnection.start({
    agentId: "fake",
    title: "Fake Agent",
    command: process.execPath,
    args: [FAKE_AGENT],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", FAKE_ACP_LOG: log },
    installHint: "Install the fake agent.",
    clientVersion: "test",
    ...(mcpServers.length > 0 ? { mcpServers: mcpServers as never } : {}),
  });
  t.after(() => connection.close());
  return { connection, log };
}

async function prompt(connection: AcpAgentConnection, sessionId: string, text: string) {
  const updates: Array<{ type: string; text?: string }> = [];
  await connection.prompt({
    sessionId,
    prompt: [{ type: "text", text }],
    handlers: {
      onUpdate: (update) => {
        if (update.type === "text") updates.push({ type: "text", text: update.text });
      },
      onNotice: () => undefined,
      onAgentNotice: () => undefined,
      requestPermission: async () => "reject",
    },
    signal: new AbortController().signal,
  });
  return updates;
}

test("a scoped Orvlet MCP server reaches a real ACP session with only the selected tools", async (t) => {
  const bridge = await bridgeFixture(t);
  const server = buildExternalAgentMcpServer({
    title: "Fake Agent",
    tools: ["list_workspaces", "get_task"],
    env: { ORVLET_MCP_BRIDGE_FILE: bridge.bridgeFile },
    execPath: process.execPath,
    scriptPath: CLI_DIST,
    isElectron: false,
  });
  assert.ok(server, "the switch produced a server");
  assert.deepEqual(server.args.slice(-6), ["--tools", "list_workspaces,get_task", "--label", "Fake Agent", "--bridge-file", bridge.bridgeFile]);

  const { connection, log } = await startAgent(t, bridge.dir, [server]);
  const sessionId = await connection.newSession(bridge.dir);
  const created = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    .find((message) => message.method === "session/new");
  assert.deepEqual(created.params.mcpServers, [server]);

  const updates = await prompt(connection, sessionId, "mcp-tools");
  const text = textOf(updates);
  assert.match(text, /mcp tools list_workspaces,get_task/u, text);
  assert.match(text, /list_workspaces:/u, text);
  assert.match(text, /\/work\/app/u, text);
  assert.equal(bridge.hellos.at(-1)?.name, "Fake Agent", "bridge calls carry the agent label");

  // Loading the session passes the same scoped server again.
  await connection.loadSession(sessionId, bridge.dir);
  const loaded = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    .find((message) => message.method === "session/load");
  assert.deepEqual(loaded.params.mcpServers, [server]);
});

test("an agent with the switch off sees no MCP servers and works unchanged", async (t) => {
  const bridge = await bridgeFixture(t);
  const { connection, log } = await startAgent(t, bridge.dir, []);
  const sessionId = await connection.newSession(bridge.dir);
  const created = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    .find((message) => message.method === "session/new");
  assert.deepEqual(created.params.mcpServers, []);
  const updates = await prompt(connection, sessionId, "mcp-tools");
  assert.match(textOf(updates), /no mcp servers/u);
  assert.deepEqual(bridge.hellos, [], "no bridge connection was made");
});


test("the per-agent setting flows from external-agents.json into the ACP session", async (t) => {
  const bridge = await bridgeFixture(t);
  const home = join(bridge.dir, "home");
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await writeFile(
    join(home, ".orvlet", "cli", "external-agents.json"),
    JSON.stringify({
      version: 1,
      agents: [
        {
          id: "fake",
          title: "Fake Agent",
          command: process.execPath,
          args: [FAKE_AGENT],
          env: [],
        },
      ],
      mcpTools: { fake: ["list_workspaces", "get_task"] },
    }),
  );
  const env = {
    HOME: home,
    PATH: process.env.PATH ?? "",
    ORVLET_MCP_BRIDGE_FILE: bridge.bridgeFile,
    ORVLET_MCP_SERVER_SCRIPT: CLI_DIST,
    ORVLET_MCP_SERVER_EXEC: process.execPath,
  };
  const port = await resolveExternalAgentForApp({
    request: { agentId: "fake", useWorktree: false },
    resume: false,
    sessionId: "session-1" as never,
    sessionStore: {} as never,
    workspacePath: bridge.dir,
    env,
    clientVersion: "test",
  });
  assert.ok(port, "the custom ACP agent resolved");
  t.after(() => port.close());
  const updates: Array<{ type: string; text?: string }> = [];
  const result = await port.runTurn({
    prompt: [{ type: "text", text: "mcp-tools" }],
    cwd: bridge.dir,
    signal: new AbortController().signal,
    handlers: {
      onUpdate: (update) => {
        if (update.type === "text") updates.push({ type: "text", text: update.text });
      },
      onNotice: () => undefined,
      onAgentNotice: () => undefined,
      requestPermission: async () => "reject",
    },
  });
  assert.equal(result.stopReason, "end_turn");
  assert.match(textOf(updates), /mcp tools list_workspaces,get_task/u);
  assert.equal(bridge.hellos.at(-1)?.name, "Fake Agent");
});
