// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-profiles.test.ts
// specs/acp.md, "Profiles": `_meta.orvlet.agentProfile` and `permissionProfile` on session/new,
// resolved like a desktop task and kept as snapshots that session/resume applies again.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { acpSessionProfiles } from "../src/acp/agent.ts";
import { createAcpHome, FakeAcpClient, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let model: FakeModel;
let home: AcpHome;
let client: FakeAcpClient;
let server: Promise<void>;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  // The project's sandbox is Read only, so the built-in Full access profile would widen it.
  await writeFile(
    join(home.home, ".orvlet", "cli", "command-sandbox.json"),
    JSON.stringify({ version: 1, default: { mode: "read-only", network: "off", autoApprove: false } }),
  );
  client = new FakeAcpClient();
  server = runOrvletAcpAgent({
    env: home.env,
    input: client.input,
    output: client.output,
    stderr: { write: () => true } as never,
    version: "test",
  });
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
});

after(async () => {
  client.input.end();
  await server;
  await model.close();
  await home.cleanup();
});

function offeredTools(body: Record<string, unknown>): string[] {
  return ((body.tools ?? []) as Array<{ function?: { name?: string } }>).map((tool) => tool.function?.name ?? "");
}

async function promptOnce(sessionId: string): Promise<Record<string, unknown>> {
  model.script.push({ text: ["Done."] });
  const before = model.turnRequests.length;
  const response = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Look around" }] });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  assert.ok(model.turnRequests.length > before, "the model was asked");
  return model.turnRequests.at(-1)!;
}

test("_meta.orvlet is validated", () => {
  assert.deepEqual(acpSessionProfiles(undefined), {});
  assert.deepEqual(acpSessionProfiles({ other: 1 }), {});
  assert.deepEqual(acpSessionProfiles({ orvlet: { agentProfile: "reviewer" } }), { agentProfile: "reviewer" });
  assert.throws(() => acpSessionProfiles({ orvlet: "reviewer" }), /must be an object/u);
  assert.throws(() => acpSessionProfiles({ orvlet: { permissionProfile: "../x y" } }), /profile id/u);
});

test("the Reviewer profile hides editing tools, and a resumed session keeps it", { timeout: 90_000 }, async () => {
  const created = await client.call("session/new", {
    cwd: home.workspace,
    mcpServers: [],
    _meta: { orvlet: { agentProfile: "reviewer" } },
  });
  assert.equal(created.error, undefined, JSON.stringify(created.error));
  const sessionId = (created.result as { sessionId: string }).sessionId;
  const tools = offeredTools(await promptOnce(sessionId));
  assert.ok(tools.includes("Read"), tools.join(","));
  assert.ok(!tools.includes("Write") && !tools.includes("Edit"), tools.join(","));

  await client.call("session/close", { sessionId });
  const resumed = await client.call("session/resume", { sessionId, cwd: home.workspace });
  assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
  const again = offeredTools(await promptOnce(sessionId));
  assert.ok(!again.includes("Write"), "the stored snapshot still restricts the resumed session");
  await client.call("session/close", { sessionId });
});

test("the Planner profile starts in plan mode", { timeout: 60_000 }, async () => {
  const created = await client.call("session/new", {
    cwd: home.workspace,
    mcpServers: [],
    _meta: { orvlet: { agentProfile: "planner" } },
  });
  assert.equal(created.error, undefined, JSON.stringify(created.error));
  const result = created.result as { sessionId: string; modes: { currentModeId: string } };
  assert.equal(result.modes.currentModeId, "plan");
  await client.call("session/close", { sessionId: result.sessionId });
});

test("an unknown agent profile and a widening permission profile are refused", { timeout: 60_000 }, async () => {
  const unknown = await client.call("session/new", {
    cwd: home.workspace,
    mcpServers: [],
    _meta: { orvlet: { agentProfile: "custom:does-not-exist" } },
  });
  assert.equal((unknown.error as { code: number }).code, -32602, JSON.stringify(unknown));
  const widening = await client.call("session/new", {
    cwd: home.workspace,
    mcpServers: [],
    _meta: { orvlet: { permissionProfile: "full-access" } },
  });
  assert.equal((widening.error as { code: number }).code, -32602, JSON.stringify(widening));
  assert.match((widening.error as { message: string }).message, /allows more than this project's settings/u);
  const narrowing = await client.call("session/new", {
    cwd: home.workspace,
    mcpServers: [],
    _meta: { orvlet: { permissionProfile: "read-only" } },
  });
  assert.equal(narrowing.error, undefined, JSON.stringify(narrowing.error));
  await client.call("session/close", { sessionId: (narrowing.result as { sessionId: string }).sessionId });
});
