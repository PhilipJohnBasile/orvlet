// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/working-folder-acp.test.ts
// (the runtime is loaded from the built @orvlet/core and @orvlet/adapters packages: build them
// first after changes). `/cd` and `/pwd` end to end over the ACP server with an isolated home and a
// scripted OpenAI-compatible model on 127.0.0.1 (specs/core-slash-commands.md, "Working folder"):
// after `/cd sub` the model's next Bash and Read calls run in `sub`; a refused `/cd` changes nothing;
// an additional project folder is accepted; neither command makes a model request.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, realpath, writeFile } from "node:fs/promises";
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
let sub = "";
let shared = "";
let outside = "";

const text = (message: Message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content));
const toolOutputs = (body: Body) => (body.messages ?? []).filter((message) => message.role === "tool").map(text);

before(async () => {
  model = await startScriptedModel();
  home = await createAcpHome(model.port);
  sub = join(home.workspace, "packages", "app");
  await mkdir(sub, { recursive: true });
  await writeFile(join(sub, "notes.txt"), "notes inside the app folder\n");
  await writeFile(join(home.workspace, "notes.txt"), "notes at the project root\n");
  // An additional project folder (specs/multi-folder-projects.md) and a folder outside the project.
  shared = join(home.home, "shared-lib");
  outside = join(home.home, "elsewhere");
  await mkdir(shared, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(
    join(home.home, ".orvlet", "cli", "project-folders.json"),
    JSON.stringify({ version: 1, projects: { [home.workspace]: { folders: [shared] } } }),
  );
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

/** Text the runtime streamed to the client since `from` (the local replies arrive this way). */
function streamedSince(from: number): string {
  return JSON.stringify(client.notifications.slice(from));
}

async function runPwdAndRead(id: string) {
  const start = model.requests.length;
  model.script.push(
    async () => ({ toolCall: { id: `bash_${id}`, name: "Bash", arguments: { command: "pwd -P", description: "Print the folder" } } }),
    async () => ({ toolCall: { id: `read_${id}`, name: "Read", arguments: { file_path: "notes.txt" } } }),
    async () => ({ text: "Done." }),
  );
  await prompt("Where are you?");
  const last = model.requests.at(-1)!;
  assert.equal(model.requests.length - start, 3);
  return toolOutputs(last).slice(-2);
}

test("/cd moves the task's working folder; later tool calls run there", { timeout: 60_000 }, async () => {
  const requests = model.requests.length;
  const from = client.notifications.length;
  await prompt("/cd packages/app");
  assert.equal(model.requests.length, requests, "/cd makes no model request");
  assert.match(streamedSince(from), new RegExp(`Working folder: ${sub.replace(/[/\\.]/gu, "\\$&")}`, "u"));

  const [bash, read] = await runPwdAndRead("1");
  assert.match(bash!, new RegExp((await realpath(sub)).replace(/[/\\.]/gu, "\\$&"), "u"), "Bash runs in the new folder");
  assert.match(read!, /notes inside the app folder/u, "a relative Read resolves against the new folder");
  // The model was told about the move.
  assert.ok(
    (model.requests.at(-1)!.messages ?? []).some((message) => text(message).includes("changed this task's working folder with /cd")),
  );
});

test("/pwd reports the folder; a refused /cd changes nothing", { timeout: 60_000 }, async () => {
  const requests = model.requests.length;
  let from = client.notifications.length;
  await prompt("/pwd");
  assert.match(streamedSince(from), /Working folder: .*packages\/app/u);
  assert.match(streamedSince(from), /Additional project folders: .*shared-lib/u);

  from = client.notifications.length;
  await prompt(`/cd ${outside}`);
  assert.match(streamedSince(from), /is outside this project/u);
  from = client.notifications.length;
  await prompt("/cd missing-folder");
  assert.match(streamedSince(from), /does not exist/u);
  assert.equal(model.requests.length, requests, "no model request for /pwd or refused /cd");

  const [bash] = await runPwdAndRead("2");
  assert.match(bash!, /packages\/app/u, "the refused /cd left the working folder where it was");
});

test("/cd accepts an additional project folder and /cd alone returns to the project folder", { timeout: 60_000 }, async () => {
  let from = client.notifications.length;
  await prompt(`/cd ${shared}`);
  assert.match(streamedSince(from), /Working folder: .*shared-lib/u);
  const [inShared] = await runPwdAndRead("3");
  assert.match(inShared!, /shared-lib/u);

  from = client.notifications.length;
  await prompt("/cd");
  assert.match(streamedSince(from), /Working folder: /u);
  const [bash, read] = await runPwdAndRead("4");
  assert.match(bash!, new RegExp(`${(await realpath(home.workspace)).replace(/[/\\.]/gu, "\\$&")}\\b`, "u"));
  assert.doesNotMatch(bash!, /packages\/app|shared-lib/u);
  assert.match(read!, /notes at the project root/u);
});
