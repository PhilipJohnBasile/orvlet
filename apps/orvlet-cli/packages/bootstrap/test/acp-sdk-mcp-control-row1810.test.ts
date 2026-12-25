// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-sdk-mcp-control-row1810.test.ts
// specs/sdk-host-control.md row 1810: runtime MCP server control, against the real runtime, a
// scripted model and a real stdio MCP server (the settings inspector's fixture): add, remove,
// reconnect, enable and disable a server of a running session, set a timeout and per-tool policies,
// read status/source/capabilities/tools/errors, and call a tool or read a resource directly. Every
// change shows in the tools the model is offered on the next turn.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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
let sessionId = "";
let marker = "";
type Json = Record<string, any>;
let permissionAnswers: Array<"allow" | "deny"> = [];
const permissionAsks: Json[] = [];

before(async () => {
  model = await startFakeModel([], { skipMemoryExtraction: true });
  home = await createAcpHome(model.port);
  marker = join(home.home, "marker.txt");
  client = new FakeAcpClient();
  client.onServerRequest = (request) => {
    const params = request.params as Json;
    permissionAsks.push(params);
    const choice = permissionAnswers.shift() ?? "allow";
    const options = params.options as Array<{ optionId: string; kind: string }>;
    const option = choice === "allow" ? options.find((entry) => entry.kind === "allow_once") : options.find((entry) => entry.kind === "reject_once");
    return { outcome: { outcome: "selected", optionId: option!.optionId } };
  };
  server = runOrvletAcpAgent({ env: home.env, input: client.input, output: client.output, stderr: { write: () => true } as never, version: "test" });
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
  sessionId = (created.result as { sessionId: string }).sessionId;
});

after(async () => {
  client.input.end();
  await server;
  await model.close();
  await home.cleanup();
});

const call = async (method: string, params: Json) => client.call(`_orvlet/mcp/${method}`, { sessionId, ...params });
const ok = (response: { result?: unknown; error?: unknown }): Json => {
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result as Json;
};
const fixtureServer = async (): Promise<Json | undefined> => ((ok(await call("status", {})).servers as Json[]).find((entry) => entry.name === "fixture"));
const offered = (body: Record<string, unknown>) => ((body.tools as Array<{ function: { name: string } }>) ?? []).map((tool) => tool.function.name);
async function turn(text: string): Promise<string[]> {
  model.script.length = 0;
  model.script.push({ text: ["ok"] });
  const before = model.turnRequests.length;
  const response = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return offered(model.turnRequests[before]!);
}

test("row 1810: add a server to a running session; status shows source, capabilities, tools; the next turn offers them", { timeout: 120_000 }, async () => {
  assert.equal(await fixtureServer(), undefined);
  assert.ok(!(await turn("before")).some((name) => name.startsWith("mcp__fixture__")));
  const added = ok(
    await call("add", {
      server: { type: "stdio", name: "fixture", command: process.execPath, args: [FIXTURE], env: [{ name: "INSPECT_FIXTURE_MARKER", value: marker }] },
    }),
  ).server as Json;
  assert.equal(added.name, "fixture");
  assert.equal(added.status, "connected", JSON.stringify(added));
  assert.equal(added.source, "sdk");
  assert.equal(added.transport, "stdio");
  assert.equal(added.enabled, true);
  assert.deepEqual(added.capabilities, { tools: true, resources: true, prompts: true });
  assert.deepEqual(added.tools.map((tool: Json) => [tool.toolName, tool.name, tool.policy, tool.offered]).sort(), [
    ["delete_everything", "mcp__fixture__delete_everything", "default", true],
    ["echo", "mcp__fixture__echo", "default", true],
  ]);
  assert.deepEqual(added.tools.find((tool: Json) => tool.toolName === "echo").annotations, { readOnlyHint: true });
  const names = await turn("after adding");
  assert.ok(names.includes("mcp__fixture__echo") && names.includes("mcp__fixture__delete_everything"), `offered: ${names.join(", ")}`);
  // A name that is taken or reserved is refused; the session's own servers are not replaced.
  const reserved = await call("add", { server: { type: "stdio", name: "node_repl", command: "x", args: [], env: [] } });
  assert.equal((reserved.error as Json).data.reason, "refused");
  const again = await call("add", { server: { type: "stdio", name: "fixture", command: process.execPath, args: [FIXTURE], env: [] } });
  assert.equal(again.error, undefined, "an SDK-added server may be replaced by the program that added it");
});

test("row 1810: per-tool policies reach the next turn; ask removes 'always allow', deny removes the tool", { timeout: 120_000 }, async () => {
  const denied = ok(await call("set_tool_policy", { server: "fixture", tool: "delete_everything", policy: "deny" })).server as Json;
  assert.equal(denied.tools.find((tool: Json) => tool.toolName === "delete_everything").policy, "deny");
  assert.equal(denied.tools.find((tool: Json) => tool.toolName === "delete_everything").offered, false);
  const names = await turn("after deny");
  assert.ok(!names.includes("mcp__fixture__delete_everything") && names.includes("mcp__fixture__echo"));
  const direct = await call("call_tool", { server: "fixture", tool: "delete_everything", arguments: {} });
  assert.equal((direct.error as Json).data.reason, "refused", "a denied tool cannot be called directly either");

  // Ask: the tool always asks and offers no "always allow".
  ok(await call("set_tool_policy", { server: "fixture", tool: "echo", policy: "ask" }));
  model.script.length = 0;
  model.script.push({ toolCall: { id: "call_echo", name: "mcp__fixture__echo", arguments: { text: "hello" } } }, { text: ["Echoed."] });
  const asksBefore = permissionAsks.length;
  await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Echo hello" }] });
  const ask = permissionAsks.slice(asksBefore)[0]!;
  assert.ok(ask, "the policy made the tool ask");
  assert.ok(!(ask.options as Array<{ kind: string }>).some((option) => option.kind === "allow_always"), "no 'always allow' for an ask policy");
  const policies = ((await fixtureServer())!.tools as Json[]).map((tool) => [tool.toolName, tool.policy]).sort();
  assert.deepEqual(policies, [["delete_everything", "deny"], ["echo", "ask"]]);

  ok(await call("set_tool_policy", { server: "fixture", tool: "delete_everything", policy: "default" }));
  ok(await call("set_tool_policy", { server: "fixture", tool: "echo", policy: "default" }));
  assert.ok((await turn("policies cleared")).includes("mcp__fixture__delete_everything"));
  const missing = await call("set_tool_policy", { server: "fixture", tool: "nope", policy: "deny" });
  assert.equal((missing.error as Json).code, -32002);
});

test("row 1810: enable and disable, timeout, reconnect and remove", { timeout: 120_000 }, async () => {
  const disabled = ok(await call("set_enabled", { name: "fixture", enabled: false })).server as Json;
  assert.equal(disabled.enabled, false);
  assert.ok(!(await turn("while disabled")).some((name) => name.startsWith("mcp__fixture__")), "a disabled server's tools are not offered");
  assert.equal((await call("call_tool", { server: "fixture", tool: "echo", arguments: { text: "x" } })).error !== undefined, true, "nor callable");
  const enabled = ok(await call("set_enabled", { name: "fixture", enabled: true })).server as Json;
  assert.equal(enabled.enabled, true);
  assert.ok((await turn("enabled again")).includes("mcp__fixture__echo"));

  const timed = ok(await call("set_timeout", { name: "fixture", timeoutMs: 7_000 })).server as Json;
  assert.equal(timed.timeoutMs, 7_000);
  assert.equal(timed.status, "connected", "the server reconnected with its new timeout");
  assert.equal((await fixtureServer())!.timeoutMs, 7_000);
  assert.equal((await call("set_timeout", { name: "fixture", timeoutMs: 5 })).error !== undefined, true);

  const reconnected = ok(await call("reconnect", { name: "fixture" })).server as Json;
  assert.equal(reconnected.status, "connected");
  assert.ok((await turn("after reconnect")).includes("mcp__fixture__echo"));

  ok(await call("remove", { name: "fixture" }));
  assert.equal(await fixtureServer(), undefined);
  assert.ok(!(await turn("after removal")).some((name) => name.startsWith("mcp__fixture__")));
  const gone = await call("remove", { name: "fixture" });
  assert.equal((gone.error as Json).code, -32002);
});

test("row 1810: a server that cannot start reports its error", { timeout: 120_000 }, async () => {
  const response = await call("add", { server: { type: "stdio", name: "broken", command: "/nonexistent/orvlet-no-such-mcp-server", args: [], env: [] } });
  const failed = response.error ? { name: "broken", status: "failed", error: (response.error as Json).message } : (response.result as Json).server;
  assert.equal(failed.status, "failed", JSON.stringify(response));
  assert.ok(String(failed.error ?? "").length > 0, "the error is reported");
  // Whatever happened, status lists no half-added server that offers tools.
  const listed = (ok(await call("status", {})).servers as Json[]).find((entry) => entry.name === "broken");
  if (listed) {
    assert.notEqual(listed.status, "connected");
    assert.deepEqual(listed.tools, []);
    ok(await call("remove", { name: "broken" }));
  }
});

test("row 1810: a tool call and a resource read made directly by the program", { timeout: 120_000 }, async () => {
  ok(await call("add", { server: { type: "stdio", name: "fixture", command: process.execPath, args: [FIXTURE], env: [{ name: "INSPECT_FIXTURE_MARKER", value: marker }] } }));
  permissionAnswers = ["allow"];
  const asksBefore = permissionAsks.length;
  const echoed = ok(await call("call_tool", { server: "fixture", tool: "echo", arguments: { text: "direct hello" } }));
  assert.equal(echoed.result.structuredContent.echoed, "direct hello");
  assert.equal(typeof echoed.durationMs, "number");
  const asked = permissionAsks.slice(asksBefore);
  assert.equal(asked.length, 1, "a direct call asks like a model's call");
  assert.match(asked[0]!.toolCall.title, /Use “echo” from fixture/u);
  assert.deepEqual(asked[0]!.options.map((option: Json) => option.kind), ["allow_once", "reject_once"]);

  permissionAnswers = ["deny"];
  const refused = await call("call_tool", { server: "fixture", tool: "delete_everything", arguments: {} });
  assert.equal((refused.error as Json).data.reason, "not_approved");
  await assert.rejects(readFile(marker, "utf8"), /ENOENT/u, "the refused tool never ran");

  const unknown = await call("call_tool", { server: "fixture", tool: "nope", arguments: {} });
  assert.equal((unknown.error as Json).code, -32002);
  const notConnected = await call("call_tool", { server: "ghost", tool: "echo", arguments: {} });
  assert.ok(notConnected.error);

  const resource = ok(await call("read_resource", { server: "fixture", uri: "notes://today" }));
  assert.ok(Array.isArray(resource.contents) && resource.contents.length > 0);
  assert.equal(resource.contents[0].uri, "notes://today");
  const badResource = await call("read_resource", { server: "ghost", uri: "notes://today" });
  assert.ok(badResource.error);
  ok(await call("remove", { name: "fixture" }));
});

test("row 1810: malformed requests are refused", { timeout: 60_000 }, async () => {
  for (const [method, params] of [
    ["add", { server: { type: "stdio", name: "", command: "x", args: [], env: [] } }],
    ["set_timeout", { name: "fixture", timeoutMs: "soon" }],
    ["set_tool_policy", { server: "fixture", tool: "echo", policy: "maybe" }],
    ["set_enabled", { name: "fixture", enabled: "yes" }],
    ["call_tool", { server: "fixture", tool: "echo", arguments: "text" }],
  ] as Array<[string, Json]>) {
    const response = await call(method, params);
    assert.equal((response.error as Json).code, -32602, method);
  }
});
