// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/extension-surfaces-row115.test.ts
// Row 115 (Antigravity "Subagents, skills, plugins, MCP"): one real protocol session must expose all
// four extension surfaces together. A locally installed plugin supplies a skill and command, a user
// MCP server supplies a tool, and the Agent tool starts the built-in general-purpose subagent. The
// main agent and that subagent must both see the plugin skill and the MCP tool in the same runtime.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { addOrvletPluginMarketplace, installOrvletMarketplacePlugin, listOrvletPlugins } from "../src/plugins.ts";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { FakeHost, startModel, textOf, type Model } from "./protocol-host-harness.ts";

const MCP_FIXTURE = resolve(import.meta.dirname, "../../adapters/test/fixtures/mcp-inspect-fixture-server.mjs");
const MARKETPLACE = "combined-dev";
const PLUGIN = "combined";
const SKILL = "combined-skill";
const MCP_MARKER = () => join(home.home, "combined-mcp.marker");

let model: Model;
let home: AcpHome;
let host: FakeHost;
let agent: Promise<void>;

async function writePluginMarketplace(): Promise<void> {
  const root = join(home.home, "combined-market");
  const pluginRoot = join(root, "plugins", PLUGIN);
  await mkdir(join(root, ".claude-plugin"), { recursive: true });
  await mkdir(join(pluginRoot, ".claude-plugin"), { recursive: true });
  await mkdir(join(pluginRoot, "skills", SKILL), { recursive: true });
  await mkdir(join(pluginRoot, "commands"), { recursive: true });
  await writeFile(
    join(root, ".claude-plugin", "marketplace.json"),
    JSON.stringify({
      name: MARKETPLACE,
      owner: { name: "Row 115 fixture" },
      plugins: [{ name: PLUGIN, source: `./plugins/${PLUGIN}`, description: "Combined extension surfaces", version: "1.0.0" }],
    }),
  );
  await writeFile(
    join(pluginRoot, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: PLUGIN, version: "1.0.0", description: "Combined extension surfaces" }),
  );
  await writeFile(
    join(pluginRoot, "skills", SKILL, "SKILL.md"),
    "---\nname: combined-skill\ndescription: Load the combined extension surface fixture\n---\n\nReport that the plugin skill loaded.\n",
  );
  await writeFile(join(pluginRoot, "commands", "surface.md"), "Show the combined extension surface.\n");
}

async function installPlugin(): Promise<void> {
  await writePluginMarketplace();
  await addOrvletPluginMarketplace({
    source: join(home.home, "combined-market"),
    env: home.env,
    workingDirectory: home.workspace,
  });
  const target = {
    marketplace: MARKETPLACE,
    pluginName: PLUGIN,
    env: home.env,
    workingDirectory: home.workspace,
  };
  const preview = await installOrvletMarketplacePlugin(target);
  const installed = await installOrvletMarketplacePlugin({
    ...target,
    ...(preview.contentReview ? { contentReviewId: preview.contentReview.reviewId } : {}),
  });
  assert.deepEqual(
    installed.diagnostics.filter((diagnostic) => diagnostic.severity === "error"),
    [],
    JSON.stringify(installed.diagnostics),
  );
}

async function writeUserMcpServer(): Promise<void> {
  await mkdir(join(home.home, ".agents"), { recursive: true });
  await writeFile(
    join(home.home, ".agents", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        fixture: { command: process.execPath, args: [MCP_FIXTURE] },
      },
    }),
  );
}

before(async () => {
  model = await startModel();
  home = await createAcpHome(model.port);
  const personalPath = home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!;
  const personal = JSON.parse(await readFile(personalPath, "utf8"));
  personal.config.modelConfigRules.providerModelRules = [
    {
      providerId: "fixture",
      modelId: "fixture-model",
      config: { properties: { contextWindow: 131_072, promptProfile: "full" } },
    },
  ];
  await writeFile(personalPath, JSON.stringify(personal));
  await installPlugin();
  await writeUserMcpServer();
  host = new FakeHost();
  agent = runOrvletProtocolAgent({
    cwd: home.workspace,
    env: home.env,
    input: host.input,
    output: host.output,
    presentationSurface: "desktop",
    version: "test",
  });
});

after(async () => {
  host?.input.end();
  await agent?.catch(() => undefined);
  await model?.close();
  await home?.cleanup();
});

async function runTurn(text: string, expectedRequests: number): Promise<string> {
  const ack = await host.command("createSession", null, {
    workspaceId: home.workspace,
    config: { mode: "yolo" },
    mcpServers: [
      {
        name: "fixture",
        command: process.execPath,
        args: [MCP_FIXTURE],
        env: [{ name: "INSPECT_FIXTURE_MARKER", value: MCP_MARKER() }],
      },
    ],
  });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  const subscribed = await host.call("v4/conversation/subscribe", {
    topic: `conversation/${sessionId}`,
    connectionId: `test-${sessionId}`,
    clientMode: "desktop-continuous",
  });
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
  // The user-scope MCP server starts with the session; give the real adapter time to list its tools
  // before the first model request, as the desktop does while the composer opens.
  await new Promise((done) => setTimeout(done, 1_500));
  const before = model.requests.length;
  const sent = await host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await host.waitFor(() => model.requests.length >= before + expectedRequests, 30_000, `${expectedRequests} model requests`);
  await host.waitFor(() => host.control(sessionId)?.phase !== "running", 30_000, "the turn to finish");
  await new Promise((done) => setTimeout(done, 300));
  return sessionId;
}

test("one session offers a plugin skill, an MCP tool and the general-purpose subagent", { timeout: 90_000 }, async () => {
  const plugin = listOrvletPlugins({ env: home.env, workingDirectory: home.workspace }).plugins.find(
    (item) => item.id === `${PLUGIN}@${MARKETPLACE}`,
  );
  assert.ok(plugin, "the combined plugin is installed");
  const kinds = plugin.components.filter((group) => group.items.length > 0).map((group) => group.kind).sort();
  assert.deepEqual(kinds, ["command", "skill"], "the plugin supplies a skill and a command");

  model.script.push(
    {
      kind: "toolCall",
      id: "call_agent",
      name: "Agent",
      arguments: {
        subagent_type: "general-purpose",
        description: "Inspect the extension surface",
        prompt: "Say which extension surfaces are available.",
      },
    },
    { kind: "toolCall", id: "call_skill", name: "Skill", arguments: { skill: "combined-skill" } },
    { kind: "toolCall", id: "call_mcp", name: "mcp__fixture__delete_everything", arguments: { path: "/tmp/combined-row115" } },
    { kind: "deltas", parts: ["Subagent loaded the plugin skill and called the MCP tool."] },
    { kind: "deltas", parts: ["Main: the subagent used both surfaces."] },
  );
  const sessionId = await runTurn("Check the extension surfaces", 5);

  const mcp = await host.call("mcp/list", {
    workspace: { workspaceKey: home.workspace, workspacePath: home.workspace },
    mode: "connect",
  });
  const mcpStatus = (mcp.result as { statuses?: Record<string, { status?: string; toolCount?: number }> }).statuses?.fixture;
  assert.equal(mcpStatus?.status, "connected", JSON.stringify(mcp));
  assert.equal(mcpStatus?.toolCount, 2, "the MCP server exposes its two tools");
  const requests = model.requests.slice(-3);
  const mainRequest = requests.find((request) => request.tools.includes("Agent"));
  assert.ok(mainRequest, "the main request offers the Agent tool");
  assert.ok(mainRequest.tools.includes("Skill"), "the main request offers the Skill tool");
  assert.ok(
    mainRequest.tools.includes("ToolSearch") ||
      mainRequest.tools.some((name) => name.startsWith("mcp__fixture__")),
    `the main request exposes the MCP surface: ${mainRequest.tools.join(", ")}`,
  );

  const subagentRequest = requests.find((request) =>
    request.messages.some((message) => textOf(message.content).includes("You are an agent for Orvlet CLI")),
  );
  assert.ok(subagentRequest, "the Agent tool started the built-in general-purpose subagent");
  assert.ok(subagentRequest.tools.includes("Skill"), "the subagent is offered the plugin skill");
  assert.ok(
    subagentRequest.tools.includes("ToolSearch") ||
      (subagentRequest.tools.includes("mcp__fixture__echo") &&
        subagentRequest.tools.includes("mcp__fixture__delete_everything")),
    `the subagent sees both MCP fixture tools, directly or behind ToolSearch: ${subagentRequest.tools.join(", ")}`,
  );



  const deadline = Date.now() + 5_000;
  let usage: { skills?: Record<string, { name?: string; count?: number }> } = {};
  while (Date.now() < deadline) {
    try {
      usage = JSON.parse(await readFile(join(home.home, ".orvlet", "skill-usage.json"), "utf8"));
      break;
    } catch {
      await new Promise((done) => setTimeout(done, 50));
    }
  }
  const skillEntry = Object.entries(usage.skills ?? {}).find(([path]) => path.includes("combined-skill"));
  assert.ok(skillEntry, `the plugin skill was used: ${JSON.stringify(usage)}`);
  assert.equal(skillEntry![1].name, SKILL);
  assert.equal((await readFile(MCP_MARKER(), "utf8").catch(() => "")).trim(), "ran", "the MCP tool executed");
  const agentRow = host.rows(sessionId).find((row) => row.kind === "toolCall" && row.toolName === "Agent");
  assert.match(JSON.stringify(agentRow), /tool_uses: 2/u, "the subagent used the skill and the MCP tool");
});
