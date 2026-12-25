// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-coding-agent-tool-profile-row2134.test.ts
// (the runtime is loaded from the built @orvlet/core package: build it first after core changes).
// Ledger row 2134: a model configured for the coding-agent tool profile is sent only the shell, file
// read/write/edit and file/text search tool schemas on the first request, through the real agent
// runtime and the OpenAI-compatible request path; the same session without the profile is sent far more.
import assert from "node:assert/strict";
import test from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient, startFakeModel } from "./acp-harness.ts";

async function firstRequestTools(modelProperties: Record<string, unknown>): Promise<{ names: string[]; bytes: number }> {
  const model = await startFakeModel([{ text: ["Done."] }]);
  const home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full", ...modelProperties } });
  const client = new FakeAcpClient();
  const server = runOrvletAcpAgent({ env: home.env, input: client.input, output: client.output, stderr: { write: () => true } as never, version: "test" });
  try {
    const initialized = await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    assert.equal(initialized.error, undefined, JSON.stringify(initialized.error));
    const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
    assert.equal(created.error, undefined, JSON.stringify(created.error));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    const response = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Hello" }] });
    assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
    const first = model.turnRequests[0]!;
    const tools = first.tools as { function: { name: string } }[];
    return { names: tools.map((tool) => tool.function.name), bytes: JSON.stringify(tools).length };
  } finally {
    client.input.end();
    await server;
    await model.close();
    await home.cleanup();
  }
}

test("the first request offers only shell, file and search tools under the coding-agent profile", { timeout: 120_000 }, async () => {
  const profiled = await firstRequestTools({ toolProfile: "coding-agent" });
  // Glob and Grep are registered only where search is not embedded in Bash (rg); the profile never adds more.
  const allowed = new Set(["Bash", "Edit", "Glob", "Grep", "Read", "Write"]);
  assert.ok(profiled.names.every((name) => allowed.has(name)), `offered: ${profiled.names.join(", ")}`);
  for (const required of ["Bash", "Edit", "Read", "Write"]) assert.ok(profiled.names.includes(required), `${required} is offered`);
  const plain = await firstRequestTools({});
  assert.ok(plain.names.length > profiled.names.length, `plain offers ${plain.names.length} tools`);
  assert.ok(plain.names.includes("Agent") || plain.names.includes("WebFetch"), "the unprofiled session offers the wider set");
  console.log(`row2134 real runtime first request tools: coding-agent ${profiled.names.length} tools / ${profiled.bytes} bytes; default ${plain.names.length} tools / ${plain.bytes} bytes`);
  assert.ok(profiled.bytes < plain.bytes / 4, "the first-request tool payload drops measurably");
});
