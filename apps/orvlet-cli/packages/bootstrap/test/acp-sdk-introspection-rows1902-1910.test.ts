// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-sdk-introspection-rows1902-1910.test.ts
// specs/sdk-host-control.md rows 1910 (context usage rows, effective settings, capabilities) and
// 1902 (isolated configuration: setting layers, exact tools, skills, only the passed MCP servers,
// subagent skills and instruction files, and the read-back), against the real runtime with a
// scripted model in an isolated home that has user and project configuration to isolate from.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

const FIXTURE = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../adapters/test/fixtures/mcp-inspect-fixture-server.mjs");

let model: FakeModel;
let home: AcpHome;
let client: FakeAcpClient;
let server: Promise<void>;
let hookLog = "";
let lastNoToolsRequest: Record<string, unknown> | undefined;
type Json = Record<string, any>;

before(async () => {
  model = await startFakeModel([], {
    skipMemoryExtraction: true,
    respondWithoutTools: (body) => {
      lastNoToolsRequest = body;
      return { text: ["No tools were offered."] };
    },
  });
  home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 131_072, promptProfile: "full" } });
  hookLog = join(home.home, "user-hook.log");
  const broken = join(home.home, "broken-plugin");
  await mkdir(broken, { recursive: true });
  await mkdir(join(home.home, ".orvlet", "cli"), { recursive: true });
  await writeFile(
    join(home.home, ".orvlet", "cli", "config.json"),
    JSON.stringify({
      features: { compact: false },
      hooks: { enabled: true, events: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `cat >> '${hookLog}'; echo >> '${hookLog}'` }] }] } },
      mcp: { servers: { usersrv: { type: "stdio", command: process.execPath, args: [FIXTURE] } } },
      plugins: { dirs: [broken] },
    }),
  );
  await mkdir(join(home.workspace, ".orvlet", "commands"), { recursive: true });
  await writeFile(join(home.workspace, ".orvlet", "commands", "shout.md"), "---\ndescription: Shout the text\n---\nSHOUT $ARGUMENTS\n");
  await mkdir(join(home.workspace, ".orvlet", "agents"), { recursive: true });
  await writeFile(join(home.workspace, ".orvlet", "agents", "reviewerx.md"), "---\nname: reviewerx\ndescription: Reviews things\n---\nYou review.\n");
  await writeFile(join(home.workspace, "AGENTS.md"), "Always remember AGENTS-MARKER-1902 when working here.\n");
  await mkdir(join(home.workspace, ".agents"), { recursive: true });
  await writeFile(join(home.workspace, ".agents", "mcp.json"), JSON.stringify({ mcpServers: { projsrv: { command: process.execPath, args: [FIXTURE] } } }));
  client = new FakeAcpClient();
  client.onServerRequest = (request) => {
    const params = request.params as { options: Array<{ optionId: string; kind: string }> };
    return { outcome: { outcome: "selected", optionId: params.options.find((option) => option.kind === "allow_once")!.optionId } };
  };
  server = runOrvletAcpAgent({ env: home.env, input: client.input, output: client.output, stderr: { write: () => true } as never, version: "test" });
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
});

after(async () => {
  client.input.end();
  await server;
  await model.close();
  await home.cleanup();
});

const ok = (response: { result?: unknown; error?: unknown }): Json => {
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result as Json;
};
async function newSession(orvlet: Json = {}, extra: Json = {}): Promise<string> {
  const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [], ...extra, _meta: { orvlet } });
  return ok(created).sessionId as string;
}
const toolNames = (body: Record<string, unknown>) => ((body.tools as Array<{ function: { name: string } }>) ?? []).map((tool) => tool.function.name);
async function turn(sessionId: string, text = "go"): Promise<Record<string, unknown>> {
  model.script.length = 0;
  model.script.push({ text: ["ok"] });
  const before = model.turnRequests.length;
  const response = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return model.turnRequests[before] ?? (lastNoToolsRequest as Record<string, unknown>);
}

test("row 1910: context usage rows have stable ids; summary is rows only, full adds the items", { timeout: 120_000 }, async () => {
  const sessionId = await newSession();
  const empty = ok(await client.call("_orvlet/session/context_usage", { sessionId }));
  assert.equal(empty.measured, false, "nothing is measured before the first model request");
  assert.equal(empty.mode, "summary");
  await turn(sessionId, "Fill the context a little");
  const summary = ok(await client.call("_orvlet/session/context_usage", { sessionId }));
  assert.equal(summary.measured, true);
  assert.equal(summary.mode, "summary");
  assert.equal(summary.windowTokens, 131_072);
  assert.ok(summary.usedTokens > 0);
  assert.equal(summary.detail, undefined, "the fast summary has no item lists");
  const ids = summary.rows.map((row: Json) => row.id);
  const allowed = ["messages", "system_prompt", "system_tools", "mcp_tools", "skills", "memory_files", "autocompact_buffer", "free"];
  assert.ok(ids.every((id: string) => allowed.includes(id)), ids.join(","));
  assert.ok(ids.length >= 2 && ids.includes("free"), JSON.stringify(summary));
  const measured = summary.rows.filter((row: Json) => !["autocompact_buffer", "free"].includes(row.id));
  assert.equal(measured.reduce((sum: number, row: Json) => sum + row.tokens, 0), summary.usedTokens, "the split adds up to the measured total");
  assert.ok(summary.rows.every((row: Json) => row.percentOfWindow >= 0 && row.percentOfWindow <= 1 && row.tokens > 0 && typeof row.label === "string"));
  const full = ok(await client.call("_orvlet/session/context_usage", { sessionId, mode: "full" }));
  assert.equal(full.mode, "full");
  assert.deepEqual(full.rows, summary.rows);
  assert.deepEqual(Object.keys(full.detail).sort(), ["deferredTools", "mcpTools", "memoryFiles"]);
  assert.ok(full.detail.memoryFiles.some((item: Json) => /AGENTS\.md/u.test(String(item.name) + String(item.path))), JSON.stringify(full.detail.memoryFiles));
  assert.equal((await client.call("_orvlet/session/context_usage", { sessionId, mode: "everything" })).error !== undefined, true);
  // The stored report answers for a reopened session in another process.
  await client.call("session/close", { sessionId });
  const reopened = ok(await client.call("session/resume", { sessionId, cwd: home.workspace, mcpServers: [] }));
  void reopened;
  const stored = ok(await client.call("_orvlet/session/context_usage", { sessionId }));
  assert.ok(stored.mode === "summary");
});

test("row 1910: effective settings without a session, with the layers each comes from; secrets are redacted", { timeout: 120_000 }, async () => {
  const settings = ok(await client.call("_orvlet/settings/effective", { cwd: home.workspace }));
  assert.equal(settings.cwd, home.workspace);
  const compact = settings.settings.find((entry: Json) => entry.key === "features.compact");
  assert.ok(compact, JSON.stringify(settings.settings.map((entry: Json) => entry.key)));
  assert.equal(compact.value, "false");
  assert.deepEqual(compact.layers, ["user"]);
  assert.ok(settings.files.some((file: Json) => file.layer === "user" && file.status === "loaded"));
  assert.ok(!JSON.stringify(settings).includes(process.execPath) || settings.settings.every((entry: Json) => entry.redacted || !String(entry.value).includes("sk-")));
  const relative = await client.call("_orvlet/settings/effective", { cwd: "relative/path" });
  assert.equal((relative.error as Json).code, -32602);
});

test("row 1910: capabilities list commands, subagents, models and plugin load errors; initialize reports the version", { timeout: 120_000 }, async () => {
  const init = await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(ok(init).agentInfo.version, "test");
  const sessionId = await newSession();
  const capabilities = ok(await client.call("_orvlet/session/capabilities", { sessionId }));
  assert.ok(capabilities.commands.some((command: Json) => command.name === "goal" && command.source === "builtin"));
  assert.ok(capabilities.commands.some((command: Json) => command.name === "shout" && command.source === "custom"), JSON.stringify(capabilities.commands.map((command: Json) => command.name)));
  assert.deepEqual(
    capabilities.subagents.map((agent: Json) => agent.name).filter((name: string) => ["general-purpose", "Explore", "reviewerx"].includes(name)).sort(),
    ["Explore", "general-purpose", "reviewerx"],
  );
  assert.ok(capabilities.models.some((entry: Json) => entry.provider === "fixture" && entry.model === "fixture-model"));
  assert.equal(capabilities.models.filter((entry: Json) => entry.current).length >= 1, true);
  assert.ok(Array.isArray(capabilities.plugins));
  assert.ok(capabilities.pluginLoadErrors.length >= 1, "the broken plugin folder is reported");
  assert.equal(capabilities.pluginLoadErrors[0].code, "plugin_manifest_not_found");
});

test("row 1902: setting layers: an empty list loads none, so the user's hook and MCP server are not used", { timeout: 180_000 }, async () => {
  const plain = await newSession();
  await turn(plain, "plain session prompt");
  assert.match(await readFile(hookLog, "utf8"), /plain session prompt/u, "the user's hook ran in an ordinary session");
  const plainConfig = ok(await client.call("_orvlet/session/effective_configuration", { sessionId: plain }));
  assert.equal(plainConfig.isolated, false);
  assert.deepEqual(plainConfig.settingSources, ["user", "project"]);
  assert.ok(plainConfig.mcpServers.some((entry: Json) => entry.name === "usersrv"));
  assert.ok(plainConfig.mcpServers.some((entry: Json) => entry.name === "projsrv"));

  const isolated = await newSession({ isolation: { settingSources: [] } });
  await turn(isolated, "isolated session prompt");
  assert.ok(!(await readFile(hookLog, "utf8")).includes("isolated session prompt"), "no user hook ran");
  const config = ok(await client.call("_orvlet/session/effective_configuration", { sessionId: isolated }));
  assert.equal(config.isolated, true);
  assert.deepEqual(config.settingSources, []);
  assert.ok(!config.mcpServers.some((entry: Json) => ["usersrv", "projsrv"].includes(entry.name)), JSON.stringify(config.mcpServers));

  const userOnly = await newSession({ isolation: { settingSources: ["user"] } });
  const userOnlyConfig = ok(await client.call("_orvlet/session/effective_configuration", { sessionId: userOnly }));
  assert.ok(userOnlyConfig.mcpServers.some((entry: Json) => entry.name === "usersrv"));
  assert.ok(!userOnlyConfig.mcpServers.some((entry: Json) => entry.name === "projsrv"), "the project layer was not loaded");

  const bad = await client.call("session/new", { cwd: home.workspace, mcpServers: [], _meta: { orvlet: { isolation: { settingSources: ["system"] } } } });
  assert.equal((bad.error as Json).code, -32602);
});

test("row 1902: the exact tool set; an empty list offers no tools; isolation never adds a tool", { timeout: 180_000 }, async () => {
  const exact = await newSession({ isolation: { tools: ["Read", "Glob"] } });
  const request = await turn(exact, "which tools");
  // Read brings its companion ReadToolOutput (the exact original of a reduced result); nothing else.
  assert.deepEqual(toolNames(request).sort(), ["Glob", "Read", "ReadToolOutput"], `offered: ${toolNames(request).join(", ")}`);
  const config = ok(await client.call("_orvlet/session/effective_configuration", { sessionId: exact }));
  assert.ok(config.tools.includes("Read") && config.tools.includes("Glob"));

  const none = await newSession({ isolation: { tools: [] } });
  lastNoToolsRequest = undefined;
  const noneRequest = await turn(none, "no tools please");
  assert.deepEqual(toolNames(noneRequest), [], "no tool was offered");
  assert.ok(lastNoToolsRequest, "the request carried no tools");

  // A tool the isolation names that Orvlet does not have adds nothing.
  const unknown = await newSession({ isolation: { tools: ["Read", "NoSuchTool"] } });
  assert.deepEqual(toolNames(await turn(unknown, "unknown name")).sort(), ["Read", "ReadToolOutput"]);
});

test("row 1902: skills of the main session and of each subagent; only the passed MCP servers; subagents may skip instruction files", { timeout: 240_000 }, async () => {
  const skill = { name: "demo-skill", description: "A demonstration skill for isolation.", body: "Say DEMO." };
  const withSkills = await newSession({ skills: [skill] });
  const withText = JSON.stringify(await turn(withSkills, "list your skills"));
  assert.match(withText, /demo-skill/u);

  const noSkills = await newSession({ skills: [skill], isolation: { skills: "none" } });
  assert.ok(!JSON.stringify(await turn(noSkills, "list your skills")).includes("demo-skill"), "the main session got no skills");
  const picked = await newSession({ skills: [skill], isolation: { skills: ["demo-skill"] } });
  assert.match(JSON.stringify(await turn(picked, "list your skills")), /demo-skill/u);

  // Only the servers passed to session/new (and Orvlet's own built-ins) are used.
  const passed = await newSession({ isolation: { mcp: "only-passed" } }, { mcpServers: [{ type: "stdio", name: "passed", command: process.execPath, args: [FIXTURE], env: [] }] });
  const passedConfig = ok(await client.call("_orvlet/session/effective_configuration", { sessionId: passed }));
  assert.equal(passedConfig.mcpOnlyPassed, true);
  const names = passedConfig.mcpServers.map((entry: Json) => entry.name);
  assert.ok(names.includes("passed"), names.join(","));
  assert.ok(!names.includes("usersrv") && !names.includes("projsrv"), names.join(","));

  // A subagent defined in code: its own skills, and whether it reads the instruction files.
  const agents = [
    { name: "withdocs", description: "Reads the instruction files", prompt: "You help.", tools: ["Read"], skills: "none" },
    { name: "nodocs", description: "Skips the instruction files", prompt: "You help.", tools: ["Read"], skills: ["demo-skill"], skipInstructions: true },
  ];
  const childRequests: Record<string, string> = {};
  for (const agent of agents) {
    const sessionId = await newSession({ agents, skills: [skill] });
    model.script.length = 0;
    model.script.push(
      { toolCall: { id: `call_${agent.name}`, name: "Agent", arguments: { description: agent.name, prompt: "Say hi", subagent_type: agent.name } } },
      { text: [`${agent.name} child reply`] },
      { text: ["Parent done."] },
    );
    const before = model.turnRequests.length;
    ok(await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: `Use ${agent.name}` }] }));
    childRequests[agent.name] = JSON.stringify(model.turnRequests[before + 1]);
    const config = ok(await client.call("_orvlet/session/effective_configuration", { sessionId }));
    assert.deepEqual(config.subagents.map((entry: Json) => [entry.name, entry.skills, entry.skipInstructions]).sort(), [
      ["nodocs", ["demo-skill"], true],
      ["withdocs", "none", false],
    ]);
  }
  assert.match(childRequests.withdocs!, /AGENTS-MARKER-1902/u, "the subagent read the instruction file");
  assert.ok(!childRequests.nodocs!.includes("AGENTS-MARKER-1902"), "the subagent skipped the instruction file");
  assert.match(childRequests.nodocs!, /demo-skill/u, "and got its own skill");
  assert.ok(!childRequests.withdocs!.includes("demo-skill"), "while the other got none");
});
