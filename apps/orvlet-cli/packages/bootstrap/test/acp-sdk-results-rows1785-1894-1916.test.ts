// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-sdk-results-rows1785-1894-1916.test.ts
// specs/sdk-host-control.md rows 1916 (tool display metadata and outcomes), 1785 (typed terminal
// reasons, structured output, startup failure line, shutdown rejection) and 1894 (per-run caps),
// against the real runtime with a scripted model in an isolated home.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { AcpAgent } from "../src/acp/agent.ts";
import { createAcpHome, FakeAcpClient, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let model: FakeModel;
let home: AcpHome;
let client: FakeAcpClient;
let server: Promise<void>;
const stderr: string[] = [];

type Update = Record<string, any>;

before(async () => {
  model = await startFakeModel([], { skipMemoryExtraction: true });
  // The model has a price (USD per million tokens) so the cost cap applies.
  home = await createAcpHome(model.port, undefined, {
    modelProperties: { contextWindow: 131_072, promptProfile: "full", price: { inputPerMillion: 1_000_000, outputPerMillion: 1_000_000 } },
  });
  client = new FakeAcpClient();
  server = runOrvletAcpAgent({
    env: home.env,
    input: client.input,
    output: client.output,
    stderr: { write: (text: string) => (stderr.push(String(text)), true) } as never,
    version: "test",
  });
  const init = await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(init.error, undefined);
});

after(async () => {
  client.input.end();
  await server;
  await model.close();
  await home.cleanup();
});

async function newSession(): Promise<string> {
  // Each test scripts its own model steps; leftovers of an earlier test must not leak into it.
  model.script.length = 0;
  const response = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return (response.result as { sessionId: string }).sessionId;
}

async function prompt(sessionId: string, text: string, orvlet: Record<string, unknown> = {}) {
  return client.call("session/prompt", { sessionId, prompt: [{ type: "text", text }], _meta: { orvlet } });
}

const meta = (response: { result?: unknown }) =>
  (response.result as { _meta: { orvlet: Record<string, any> } })._meta.orvlet;
const toolOf = (update: Update) => update._meta?.orvlet?.tool as Record<string, any> | undefined;
const updatesOf = (sessionId: string, toolCallId: string): Update[] =>
  client.updates(sessionId).filter((update) => update.toolCallId === toolCallId);

function answerPermissions(pick: (options: { optionId: string; kind: string }[]) => Record<string, unknown>) {
  client.onServerRequest = (request) => {
    const params = request.params as { options: { optionId: string; kind: string }[] };
    return pick(params.options);
  };
}
const allowOnce = (options: { optionId: string; kind: string }[]) => ({
  outcome: { outcome: "selected", optionId: options.find((option) => option.kind === "allow_once")!.optionId },
});

test("row 1916: tool calls carry a readable name and icon, and a result lists the files it changed", { timeout: 120_000 }, async () => {
  const sessionId = await newSession();
  const note = join(home.workspace, "note.txt");
  await writeFile(note, "hello\n");
  const written = join(home.workspace, "written.txt");
  answerPermissions(allowOnce);
  model.script.push(
    { toolCall: { id: "call_read", name: "Read", arguments: { file_path: note } } },
    { toolCall: { id: "call_write", name: "Write", arguments: { file_path: written, content: "x\n" } } },
    { text: ["Done."] },
  );
  const response = await prompt(sessionId, "Read note.txt then write written.txt");
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  const read = updatesOf(sessionId, "call_read");
  assert.deepEqual(toolOf(read[0]!), { displayName: "Read file", icon: "file" });
  assert.ok(read.every((update) => toolOf(update)?.displayName === "Read file"), "every update of the call carries it");
  const write = updatesOf(sessionId, "call_write");
  assert.deepEqual(toolOf(write[0]!), { displayName: "Write file", icon: "edit" });
  const completed = write.find((update) => update.status === "completed")!;
  assert.deepEqual(toolOf(completed)?.files, [{ path: written, role: "changed" }]);
  assert.equal(toolOf(completed)?.outcome, undefined);
});

test("row 1916: a refused permission is denied, or user_feedback when the person wrote a message", { timeout: 120_000 }, async () => {
  const sessionId = await newSession();
  const target = join(home.workspace, "refused.txt");
  answerPermissions((options) => ({
    outcome: { outcome: "selected", optionId: options.find((option) => option.kind === "reject_once")!.optionId },
  }));
  model.script.push(
    { toolCall: { id: "call_denied", name: "Write", arguments: { file_path: target, content: "x\n" } } },
    { text: ["Understood."] },
  );
  await prompt(sessionId, "Write refused.txt");
  const failed = updatesOf(sessionId, "call_denied").filter((update) => update.status === "failed");
  assert.ok(failed.length > 0);
  assert.ok(failed.every((update) => toolOf(update)?.outcome === "denied"), JSON.stringify(failed.map(toolOf)));

  client.onServerRequest = (request) => {
    const params = request.params as { options: { optionId: string; kind: string }[] };
    return {
      outcome: { outcome: "selected", optionId: params.options.find((option) => option.kind === "reject_once")!.optionId },
      _meta: { "orvlet/message": "Use b.txt instead" },
    };
  };
  model.script.push(
    { toolCall: { id: "call_feedback", name: "Write", arguments: { file_path: target, content: "y\n" } } },
    { text: ["Will do."] },
  );
  await prompt(sessionId, "Try again");
  const feedback = updatesOf(sessionId, "call_feedback").filter((update) => update.status === "failed");
  assert.ok(feedback.length > 0);
  assert.ok(feedback.every((update) => toolOf(update)?.outcome === "user_feedback"), JSON.stringify(feedback.map(toolOf)));
});

test("row 1916 and 1785: an interrupt marks the running tool call interrupted and ends the run interrupted", { timeout: 120_000 }, async () => {
  const sessionId = await newSession();
  answerPermissions(allowOnce);
  model.script.push({
    toolCall: {
      id: "call_sleep",
      name: "Bash",
      arguments: { command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"`, description: "wait" },
    },
  });
  const pending = prompt(sessionId, "Sleep a while");
  await client.waitFor(() =>
    client.updates(sessionId).some((update) => update.toolCallId === "call_sleep" && update.status === "in_progress"),
  );
  client.notify("session/cancel", { sessionId });
  const response = await pending;
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  assert.equal((response.result as { stopReason: string }).stopReason, "cancelled");
  assert.equal(meta(response).terminalReason, "interrupted");
  assert.equal(meta(response).partial, true);
  const failed = updatesOf(sessionId, "call_sleep").filter((update) => update.status === "failed");
  assert.ok(failed.some((update) => toolOf(update)?.outcome === "interrupted"), JSON.stringify(failed.map(toolOf)));
});

test("row 1785: a normal run is completed, carries its turn id on every update, usage and timings", { timeout: 120_000 }, async () => {
  const sessionId = await newSession();
  model.script.push({ text: ["All good."] });
  const response = await prompt(sessionId, "Say it");
  assert.equal((response.result as { stopReason: string }).stopReason, "end_turn");
  const orvlet = meta(response);
  assert.equal(orvlet.terminalReason, "completed");
  assert.equal(orvlet.text, "All good.");
  assert.equal(orvlet.usage.modelRequests, 1);
  assert.ok(orvlet.usage.totalTokens > 0);
  assert.ok(orvlet.usage.costUsd > 0, "the priced model reports a cost");
  assert.ok(orvlet.timings.durationMs >= 0 && typeof orvlet.timings.startedAt === "string");
  assert.equal(typeof orvlet.turnId, "string");
  const chunks = client.updates(sessionId).filter((update) => update.sessionUpdate === "agent_message_chunk");
  assert.ok(chunks.length > 0);
  assert.ok(chunks.every((update) => update._meta?.orvlet?.turnId === orvlet.turnId));
  // Without `_meta.orvlet` the result is the plain ACP result.
  model.script.push({ text: ["Plain."] });
  const plain = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "again" }] });
  assert.deepEqual(plain.result, { stopReason: "end_turn" });
});

test("row 1785: a model API error is api_error in the error data, a bare tool call without a name is malformed_tool_use", { timeout: 120_000 }, async () => {
  const sessionId = await newSession();
  model.script.push({ error: { status: 400, body: JSON.stringify({ error: { message: "bad request", type: "invalid_request_error" } }) } });
  const failed = await prompt(sessionId, "This fails");
  assert.equal((failed.error as { code: number } | undefined)?.code, -32603, JSON.stringify(failed));
  assert.equal((failed.error as { data?: { terminalReason: string } }).data?.terminalReason, "api_error", JSON.stringify(failed));

  const second = await newSession();
  model.script.push({ toolCall: { id: "", name: "", arguments: {} } });
  const malformed = await prompt(second, "Call a tool without a name");
  assert.equal((malformed.error as { data?: { terminalReason: string } }).data?.terminalReason, "malformed_tool_use", JSON.stringify(malformed));
});

test("row 1894: maxTurns stops the run at that many model requests with partial results kept", { timeout: 120_000 }, async () => {
  const sessionId = await newSession();
  for (let index = 0; index < 4; index += 1) await writeFile(join(home.workspace, `m${index}.txt`), `m${index}\n`);
  answerPermissions(allowOnce);
  for (let index = 0; index < 4; index += 1)
    model.script.push({ toolCall: { id: `call_m${index}`, name: "Read", arguments: { file_path: join(home.workspace, `m${index}.txt`) } } });
  model.script.push({ text: ["never reached"] });
  const response = await prompt(sessionId, "Read every file", { maxTurns: 2 });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  assert.equal((response.result as { stopReason: string }).stopReason, "max_turn_requests");
  const orvlet = meta(response);
  assert.equal(orvlet.terminalReason, "max_turns");
  assert.equal(orvlet.partial, true);
  assert.ok(orvlet.usage.modelRequests <= 2, `made ${orvlet.usage.modelRequests} requests`);
  assert.ok(updatesOf(sessionId, "call_m0").some((update) => update.status === "completed"), "work done before the cap is kept");
  model.script.length = 0;
});

test("row 1894: tokenBudget tells the model to pace and stops the run when it is spent; maxCostUsd stops a priced run", { timeout: 120_000 }, async () => {
  const sessionId = await newSession();
  await writeFile(join(home.workspace, "b0.txt"), "b0\n");
  answerPermissions(allowOnce);
  for (let index = 0; index < 4; index += 1)
    model.script.push({ toolCall: { id: `call_b${index}`, name: "Read", arguments: { file_path: join(home.workspace, "b0.txt") } } });
  const requestsBefore = model.turnRequests.length;
  const response = await prompt(sessionId, "Keep reading", { tokenBudget: 20 });
  const orvlet = meta(response);
  assert.equal(orvlet.terminalReason, "budget_exhausted", JSON.stringify(response));
  assert.equal((response.result as { stopReason: string }).stopReason, "max_tokens");
  assert.equal(orvlet.partial, true);
  const first = JSON.stringify(model.turnRequests[requestsBefore]);
  assert.match(first, /budget of 20 tokens/u, "the model is told the budget before its first request");
  model.script.length = 0;

  const priced = await newSession();
  for (let index = 0; index < 4; index += 1)
    model.script.push({ toolCall: { id: `call_c${index}`, name: "Read", arguments: { file_path: join(home.workspace, "b0.txt") } } });
  const cost = await prompt(priced, "Keep reading again", { maxCostUsd: 20 });
  assert.equal(meta(cost).terminalReason, "budget_exhausted", JSON.stringify(cost));
  assert.ok(meta(cost).usage.costUsd >= 20);
  model.script.length = 0;
});

test("row 1894: invalid caps are rejected with invalid params", { timeout: 60_000 }, async () => {
  const sessionId = await newSession();
  for (const bad of [{ maxTurns: 0 }, { maxTurns: 1.5 }, { maxCostUsd: -1 }, { tokenBudget: "many" }, { surprise: true }]) {
    const response = await prompt(sessionId, "x", bad);
    assert.equal((response.error as { code: number }).code, -32602, JSON.stringify(bad));
  }
});

test("row 1785: structured output is validated, repaired within the budget and reported when it never matches", { timeout: 120_000 }, async () => {
  const sessionId = await newSession();
  const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false };
  model.script.push({ text: ["not json at all"] }, { text: ['{"answer": 42}'] }, { text: ['```json\n{"answer": "forty-two"}\n```'] });
  const repaired = await prompt(sessionId, "Answer as JSON", { outputSchema: schema, outputRetries: 2 });
  assert.equal(meta(repaired).terminalReason, "completed", JSON.stringify(repaired));
  assert.deepEqual(meta(repaired).structuredOutput, { answer: "forty-two" });
  const repairRequest = JSON.stringify(model.turnRequests.at(-1));
  assert.match(repairRequest, /did not match the required JSON Schema/u);

  model.script.push({ text: ["still not json"] }, { text: ["nope"] });
  const exhausted = await prompt(sessionId, "Answer as JSON again", { outputSchema: schema, outputRetries: 1 });
  assert.equal(meta(exhausted).terminalReason, "structured_output_retries_exhausted");
  assert.equal(meta(exhausted).structuredOutput, undefined);
});

test("row 1894: a cost cap on an unpriced run is reported, not applied", { timeout: 120_000 }, async () => {
  // A second home whose model has no price.
  const plainModel = await startFakeModel([{ text: ["Fine."] }]);
  const plainHome = await createAcpHome(plainModel.port);
  const plainClient = new FakeAcpClient();
  const plainServer = runOrvletAcpAgent({
    env: plainHome.env,
    input: plainClient.input,
    output: plainClient.output,
    stderr: { write: () => true } as never,
    version: "test",
  });
  try {
    await plainClient.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const created = await plainClient.call("session/new", { cwd: plainHome.workspace, mcpServers: [] });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    const response = await plainClient.call("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "hi" }],
      _meta: { orvlet: { maxCostUsd: 0.01 } },
    });
    const orvlet = (response.result as { _meta: { orvlet: Record<string, any> } })._meta.orvlet;
    assert.equal(orvlet.terminalReason, "completed");
    assert.equal(orvlet.costCap, "unpriced");
    assert.equal(orvlet.usage.costUsd, undefined);
  } finally {
    plainClient.input.end();
    await plainServer;
    await plainModel.close();
    await plainHome.cleanup();
  }
});

test("row 1763: a steer joins the running turn, a stale turn id is refused, and none runs when idle", { timeout: 120_000 }, async () => {
  const sessionId = await newSession();
  const idle = await client.call("_orvlet/session/steer", { sessionId, text: "anything" });
  assert.equal((idle.error as { code: number }).code, -32600);

  // A slow first step keeps the turn running while the steers arrive.
  await writeFile(join(home.workspace, "steer.txt"), "steer\n");
  answerPermissions(allowOnce);
  model.script.push(
    { toolCall: { id: "call_steer", name: "Read", arguments: { file_path: join(home.workspace, "steer.txt") } }, delayMs: 1_500 },
    { text: ["Adjusted."] },
  );
  const requestsBefore = model.turnRequests.length;
  const pending = prompt(sessionId, "Start a slow answer");
  const turnStarted = () =>
    client.notifications.find((message) => message.method === "_orvlet/turn/started" && (message.params as { sessionId: string }).sessionId === sessionId);
  await client.waitFor(() => turnStarted() !== undefined, 30_000);
  const turnId = (turnStarted()!.params as { turnId: string }).turnId;
  const stale = await client.call("_orvlet/session/steer", { sessionId, text: "late", expectedTurnId: "turn_other" });
  assert.equal((stale.error as { data?: { reason: string } }).data?.reason, "stale_turn", JSON.stringify(stale));
  const steered = await client.call("_orvlet/session/steer", { sessionId, text: "Actually, also mention blue.", expectedTurnId: turnId });
  assert.equal(steered.error, undefined, JSON.stringify(steered.error));
  assert.deepEqual(steered.result, { delivery: "joined", turnId });
  const response = await pending;
  assert.equal(meta(response).terminalReason, "completed");
  assert.equal(meta(response).turnId, turnId);
  const later = model.turnRequests.slice(requestsBefore).map((body) => JSON.stringify(body)).join("\n");
  assert.match(later, /also mention blue/u, "the steer text reaches the model inside the same turn");
});

test("row 1785: a startup failure writes one structured line to standard error before it exits", { timeout: 120_000 }, async () => {
  const lines: string[] = [];
  const failing = new FakeAcpClient();
  await assert.rejects(
    runOrvletAcpAgent({
      env: home.env,
      input: failing.input,
      output: failing.output,
      stderr: { write: (text: string) => (lines.push(String(text)), true) } as never,
      model: "nowhere/none",
      version: "test",
    }),
    /not configured/u,
  );
  const structured = lines.filter((line) => line.startsWith("{"));
  assert.equal(structured.length, 1, lines.join(""));
  const parsed = JSON.parse(structured[0]!);
  assert.deepEqual(parsed, {
    orvlet: "startup_failure",
    terminalReason: "setup_failure",
    code: "model_not_configured",
    message: parsed.message,
  });
  assert.match(parsed.message, /nowhere\/none/u);

  const malformed: string[] = [];
  await assert.rejects(
    runOrvletAcpAgent({
      env: home.env,
      input: failing.input,
      output: failing.output,
      stderr: { write: (text: string) => (malformed.push(String(text)), true) } as never,
      model: "nonsense",
      version: "test",
    }),
  );
  assert.equal(JSON.parse(malformed.find((line) => line.startsWith("{"))!).code, "invalid_option");
});

test("row 1785: an agent that is shutting down refuses new work with a distinguishable reason", { timeout: 60_000 }, async () => {
  const agent = new AcpAgent({
    connection: { notify: () => undefined, request: async () => ({}) },
    createApp: async () => {
      throw new Error("not reached");
    },
    readSettings: async () => ({ allowClientFullAccess: false, permissionTimeoutMs: 60_000 }) as never,
    readMcpConfiguration: async () => ({ servers: {}, enabled: true }),
    getStoredSession: async () => null,
    listStoredSessions: async () => [],
    version: "test",
    warn: () => undefined,
    exportSession: async () => ({}),
    importSession: async () => ({ imported: false }),
  });
  await agent.handleRequest("initialize", { protocolVersion: 1, clientCapabilities: {} }, 1);
  agent.beginShutdown();
  for (const method of ["session/new", "session/prompt", "_orvlet/session/steer"]) {
    await assert.rejects(agent.handleRequest(method, {}, 2), (error: Error & { data?: { reason: string } }) => {
      assert.equal(error.data?.reason, "shutting_down");
      return true;
    });
  }
});
