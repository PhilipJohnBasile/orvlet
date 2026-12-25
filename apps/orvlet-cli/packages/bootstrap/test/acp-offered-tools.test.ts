// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-offered-tools.test.ts
// (the runtime is loaded from the built @orvlet/core package: build it first after core changes).
// A tool call runs only when the tool was offered to the model for that request
// (specs/tool-approvals.md "Only offered tools run"): a registered tool that the step's tool list
// left out (here: the Compact tool subset a model on this computer gets) is refused with a tool
// error, is never asked about and never runs.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let model: FakeModel;
let home: AcpHome;
let client: FakeAcpClient;
let server: Promise<void>;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  client = new FakeAcpClient();
  server = runOrvletAcpAgent({
    env: home.env,
    input: client.input,
    output: client.output,
    stderr: { write: () => true } as never,
    version: "test",
  });
  const response = await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
});

after(async () => {
  client.input.end();
  await server;
  await model.close();
  await home.cleanup();
});

function offeredToolNames(body: Record<string, unknown>): string[] {
  return (body.tools as { function: { name: string } }[]).map((tool) => tool.function.name);
}

test("a registered tool that was not offered for the step is refused and never runs", { timeout: 60_000 }, async () => {
  const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
  assert.equal(created.error, undefined, JSON.stringify(created.error));
  const sessionId = (created.result as { sessionId: string }).sessionId;
  // The Compact prompt profile (a model on this computer) does not offer Agent, but it is registered.
  model.script.push(
    {
      toolCall: {
        id: "call_unoffered",
        name: "Agent",
        arguments: { description: "Look around", prompt: "List the files", subagent_type: "Explore" },
      },
    },
    { text: ["Understood."] },
  );
  const requestsBefore = model.turnRequests.length;
  const asked: unknown[] = [];
  client.onServerRequest = (request) => {
    asked.push(request);
    const params = request.params as { options: { optionId: string; kind: string }[] };
    const once = params.options.find((option) => option.kind === "allow_once");
    return { outcome: { outcome: "selected", optionId: once!.optionId } };
  };
  const response = await client.call("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Change the notebook" }],
  });
  assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));

  const firstRequest = model.turnRequests[requestsBefore]!;
  const offered = offeredToolNames(firstRequest);
  assert.ok(offered.includes("Read"), `offered: ${offered.join(", ")}`);
  assert.ok(!offered.includes("Agent"), `offered: ${offered.join(", ")}`);

  assert.equal(asked.length, 0, "an unoffered tool is never asked about");
  // No subagent started: the only model requests with tools are the turn's two steps.
  assert.equal(model.turnRequests.length, requestsBefore + 2, "the unoffered tool did not run");

  // The model gets a tool error that names the tool.
  const followUp = model.turnRequests[requestsBefore + 1]!;
  const toolMessage = (followUp.messages as { role: string; content: unknown; tool_call_id?: string }[]).find(
    (message) => message.role === "tool" && message.tool_call_id === "call_unoffered",
  );
  assert.ok(toolMessage, "the model receives a result for the refused call");
  assert.match(JSON.stringify(toolMessage.content), /Tool Agent is not available in this session/u);
  const failed = client
    .updates(sessionId)
    .find(
      (update) =>
        update.sessionUpdate === "tool_call_update" &&
        update.toolCallId === "call_unoffered" &&
        update.status === "failed",
    );
  assert.ok(failed, "the refused call is reported as failed");
});
