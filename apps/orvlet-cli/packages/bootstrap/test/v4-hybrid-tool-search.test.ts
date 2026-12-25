// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-hybrid-tool-search.test.ts
// (the runtime is loaded from the built @orvlet/core package: build it first after changes).
// Meaning-based ranking of deferred tools (specs/hybrid-tool-search.md) through the real protocol
// agent with a real stdio MCP server of 48 tools: ToolSearch and per-turn selection find the
// weather tool by meaning through the Host's encoder (`interaction/embedTexts`; a deterministic
// topic encoder here, the real encoder's quality is measured by the committed benchmark), and with
// no encoder on this Mac the word matching answers exactly as before.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { connectMcp } from "./connect-mcp.ts";
import { requestText, startProtocolAgent, type ModelStep } from "./v4-host-harness.ts";

const SERVER = resolve(import.meta.dirname, "../../adapters/test/fixtures/mcp-definition-scan-fixture-server.mjs");
const TOPICS = [/weather|forecast|umbrella|rain|temperature/u, /database|sql|query/u, /calendar|event|meeting/u];
const encode = (text: string) => TOPICS.map((topic) => (topic.test(text.toLowerCase()) ? 1 : 0) + 0.01);

function toolList() {
  const tools = [];
  for (let index = 0; index < 46; index += 1) {
    tools.push({ name: `filler_${index}`, description: `Filler operation number ${index}.`, inputSchema: { type: "object", properties: {} } });
  }
  tools.push({ name: "get_forecast", description: "Returns the weather forecast for a city.", inputSchema: { type: "object", properties: { city: { type: "string" } } } });
  tools.push({ name: "run_query", description: "Runs a SQL query on the database.", inputSchema: { type: "object", properties: {} } });
  return tools;
}

async function run(encoderOnThisMac: boolean) {
  const script: ModelStep[] = [];
  const harness = await startProtocolAgent((body) => (requestText(body).includes("memory extraction subagent") ? { text: "Nothing to save." } : (script.shift() ?? { text: "Done." })), {
    modelProperties: { promptProfile: "full", contextWindow: 32_768 },
    prepareHome: async (home) => {
      const toolsFile = join(home.home, "tools.json");
      await writeFile(toolsFile, JSON.stringify(toolList()));
      await mkdir(join(home.home, ".agents"), { recursive: true });
      await writeFile(
        join(home.home, ".agents", "mcp.json"),
        JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [SERVER], env: { DEFINITION_FIXTURE_TOOLS: toolsFile } } } }),
      );
    },
  });
  const embedRequests: string[][] = [];
  harness.host.serverResponders.set("interaction/embedTexts", (params) => {
    const texts = (params as { texts: string[] }).texts;
    embedRequests.push(texts);
    return encoderOnThisMac
      ? { ok: true, identity: "local-embed@127.0.0.1", vectors: texts.map(encode) }
      : { ok: false, reason: "notLocal", errorMessage: "The chosen embeddings endpoint is not on this Mac." };
  });
  try {
    const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    await connectMcp(harness.host, harness.home.workspace, "fixture");
    const start = harness.model.turnRequests.length;
    script.push({ text: "Checked." });
    await harness.host.command("sendText", sessionId, { text: "Will it rain, do I need an umbrella?" });
    await harness.host.waitForAnswer(sessionId, "Checked.", 30_000);
    const first = harness.model.turnRequests[start]!;
    const toolNames = ((first.tools ?? []) as Array<{ name?: string; function?: { name?: string } }>).map((tool) => tool.name ?? tool.function?.name ?? "");
    return { toolNames, text: requestText(first), embedRequests };
  } finally {
    await harness.close();
  }
}

test("a request by meaning loads the weather tool through the Host's encoder", { timeout: 120_000 }, async () => {
  const { toolNames, text, embedRequests } = await run(true);
  assert.ok(toolNames.includes("ToolSearch"), "tool search is active with 48 deferred tools");
  assert.ok(toolNames.includes("mcp__fixture__get_forecast"), "selected by meaning and loaded for the first request");
  assert.ok(!toolNames.includes("mcp__fixture__run_query"));
  assert.match(text, /Tools now loaded and callable directly:[^"]*mcp__fixture__get_forecast/u);
  assert.ok(embedRequests.some((texts) => texts.length > 1), "the tool descriptions were encoded in batches");
});

test("without an encoder on this Mac nothing is selected by meaning and the word matching is unchanged", { timeout: 120_000 }, async () => {
  const { toolNames, text } = await run(false);
  assert.ok(toolNames.includes("ToolSearch"));
  assert.ok(!toolNames.includes("mcp__fixture__get_forecast"));
  assert.doesNotMatch(text, /Tools now loaded and callable directly/u);
});
