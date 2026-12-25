// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/composer-shell-only-acp.test.ts
// (the runtime is loaded from the built @orvlet/core and @orvlet/adapters packages: build them
// first after changes). End to end through the ACP server with an isolated home and a scripted
// OpenAI-compatible model (specs/composer-context-references.md, "Shell-only messages"): a message
// that is only `!command` runs the command through Bash and its approval, shows the output, and
// makes no model request; the next message carries the output to the model.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let model: FakeModel;
let home: AcpHome;
let client: FakeAcpClient;
let server: Promise<void>;
let sessionId: string;
const asked: string[] = [];

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  client = new FakeAcpClient();
  client.onServerRequest = (request) => {
    const params = request.params as { toolCall?: { title?: string }; options: { optionId: string; kind: string }[] };
    asked.push(String(params.toolCall?.title ?? request.method));
    const once = params.options.find((option) => option.kind === "allow_once");
    return { outcome: { outcome: "selected", optionId: once!.optionId } };
  };
  server = runOrvletAcpAgent({
    env: home.env,
    input: client.input,
    output: client.output,
    stderr: { write: () => true } as never,
    version: "test",
  });
  assert.equal((await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })).error, undefined);
  const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
  assert.equal(created.error, undefined, JSON.stringify(created.error));
  sessionId = (created.result as { sessionId: string }).sessionId;
});

after(async () => {
  client.input.end();
  await server;
  await model.close();
  await home.cleanup();
});

async function prompt(text: string) {
  const response = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
}

test("a !command-only message runs the command, shows its output and asks the model nothing", { timeout: 60_000 }, async () => {
  const before = model.turnRequests.length;
  await prompt("!printf 'shell-only-%s\\n' marker > shell-only.txt && cat shell-only.txt");
  assert.equal(model.turnRequests.length, before, "no model turn for a shell-only message");
  const toolUpdates = JSON.stringify(client.updates(sessionId).filter((update) => String(update.sessionUpdate).startsWith("tool_call")));
  assert.match(toolUpdates, /shell-only-marker/u, "the output is shown as the Bash call's result");
  assert.ok(asked.length >= 1, "a command that writes a file asks for approval");
});

test("the next message brings the command and its output to the model", { timeout: 60_000 }, async () => {
  const before = model.turnRequests.length;
  model.script.push({ text: ["It printed shell-only-marker."] });
  await prompt("What did that print?");
  assert.equal(model.turnRequests.length, before + 1);
  const request = JSON.stringify(model.turnRequests[before]!.messages);
  assert.match(request, /The user ran this shell command themselves from the composer/u);
  assert.match(request, /shell-only-marker/u);
  assert.match(request, /What did that print\?/u);
});
