// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/file-change-notice-acp.test.ts
// (the runtime is loaded from the built @orvlet/core and @orvlet/adapters packages: build them
// first after changes). End to end over the ACP server with an isolated home and a scripted
// OpenAI-compatible model on 127.0.0.1 (specs/file-watcher-interruption.md): the model reads a file,
// the user edits that file on disk while the turn is still running, and the model's next request in
// the same turn carries a file-change notice naming it. The agent's own edit is not announced.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient, type AcpHome } from "./acp-harness.ts";

type Message = { role: string; content: unknown; tool_call_id?: string };
type Body = { messages?: Message[]; tools?: { function: { name: string } }[]; stream?: boolean };
type Step = (body: Body) => Promise<{ toolCall: { id: string; name: string; arguments: unknown } } | { text: string }>;

interface ScriptedModel {
  port: number;
  script: Step[];
  requests: Body[];
  close(): Promise<void>;
}

async function startScriptedModel(): Promise<ScriptedModel> {
  const script: Step[] = [];
  const requests: Body[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Body;
    const tools = body.tools ?? [];
    const lastUser = [...(body.messages ?? [])].reverse().find((message) => message.role === "user");
    const memoryAgent = typeof lastUser?.content === "string" && lastUser.content.includes("memory extraction subagent");
    const main = !memoryAgent && tools.some((tool) => tool.function.name === "Edit");
    if (main) requests.push(body);
    const next = main ? script.shift() : undefined;
    const step = next ? await next(body) : { text: "Done." };
    const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Fixture" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if ("toolCall" in step) {
      send({ role: "assistant", tool_calls: [{ index: 0, id: step.toolCall.id, type: "function", function: { name: step.toolCall.name, arguments: JSON.stringify(step.toolCall.arguments) } }] });
      send({}, "tool_calls");
    } else {
      send({ content: step.text });
      send({}, "stop");
    }
    response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    script,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

let model: ScriptedModel;
let home: AcpHome;
let client: FakeAcpClient;
let server: Promise<void>;
let sessionId: string;
let filePath = "";

const text = (message: Message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content));
const notices = (body: Body) =>
  (body.messages ?? []).filter((message) => message.role === "user" && text(message).includes("<file-change-notice>"));

before(async () => {
  model = await startScriptedModel();
  home = await createAcpHome(model.port);
  filePath = join(home.workspace, "plan.md");
  await writeFile(filePath, "step one\nstep two\n");
  client = new FakeAcpClient();
  client.onServerRequest = (request) => {
    const params = request.params as { options: { optionId: string; kind: string }[] };
    const allow = params.options.find((option) => option.kind === "allow_once");
    return { outcome: { outcome: "selected", optionId: allow!.optionId } };
  };
  server = runOrvletAcpAgent({ env: home.env, input: client.input, output: client.output, stderr: { write: () => true } as never, version: "test" });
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

async function prompt(value: string) {
  const response = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: value }] });
  assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
}

test("a user edit during the turn reaches the model in the same turn", { timeout: 60_000 }, async () => {
  const start = model.requests.length;
  model.script.push(
    async () => ({ toolCall: { id: "read_1", name: "Read", arguments: { file_path: filePath } } }),
    async () => {
      // The user edits the file in their editor while the agent keeps working.
      await writeFile(filePath, "step one\nstep two\nstep three (added by the user)\n");
      return { toolCall: { id: "wait_1", name: "Wait", arguments: { duration_ms: 2_000 } } };
    },
    async () => ({ text: "I will read plan.md again." }),
  );
  await prompt("Follow plan.md");
  assert.equal(model.requests.length - start, 3, "three model requests in one turn");
  assert.equal(notices(model.requests[start + 1]!).length, 0, "no notice before the edit");
  const after = notices(model.requests[start + 2]!);
  assert.equal(after.length, 1, "the next request of the same turn carries one notice");
  assert.match(text(after[0]!), /- plan\.md \(modified\)/u);
  assert.match(text(after[0]!), /Read them again before you edit them/u);
});

test("the agent's own edit is not announced", { timeout: 60_000 }, async () => {
  const start = model.requests.length;
  model.script.push(
    async () => ({ toolCall: { id: "read_2", name: "Read", arguments: { file_path: filePath } } }),
    async () => ({ toolCall: { id: "edit_2", name: "Edit", arguments: { file_path: filePath, old_string: "step one", new_string: "step 1" } } }),
    async () => ({ toolCall: { id: "wait_2", name: "Wait", arguments: { duration_ms: 1_500 } } }),
    async () => ({ text: "Edited." }),
  );
  await prompt("Rename step one");
  assert.match(await readFile(filePath, "utf8"), /^step 1\n/u);
  const bodies = model.requests.slice(start);
  assert.equal(bodies.length, 4);
  // Notices from the first test's turn are history; count only ones added in this turn.
  const before = notices(bodies[0]!).length;
  assert.equal(notices(bodies[3]!).length, before, "no new notice for the agent's own edit");
});

test("reverting a file between turns does not start a notification loop", { timeout: 60_000 }, async () => {
  const start = model.requests.length;
  const reverted = "original plan restored while idle\n";
  await writeFile(filePath, reverted);
  model.script.push(
    async () => ({ toolCall: { id: "wait_3", name: "Wait", arguments: { duration_ms: 1_500 } } }),
    async () => ({ text: "Ready." }),
  );
  await prompt("Wait a moment without changing files");
  const bodies = model.requests.slice(start);
  assert.equal(bodies.length, 2, "only the Wait call and its result");
  assert.equal(notices(bodies[1]!).length, notices(bodies[0]!).length, "no notice for an earlier change");
  assert.equal(await readFile(filePath, "utf8"), reverted);
});
