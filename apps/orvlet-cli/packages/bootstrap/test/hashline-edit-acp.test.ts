// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/hashline-edit-acp.test.ts
// (the runtime is loaded from the built @orvlet/core and @orvlet/adapters packages: build them
// first after changes). Measured end to end with the ACP server, an isolated home and a scripted
// OpenAI-compatible model on 127.0.0.1 (specs/hashline-edits.md): a model set to hashline edits is
// offered HashlineEdit and reads in the hashline display; the scripted model takes its anchors from
// that display. Another writer then inserts lines above, and the model's edit with the old anchor
// lands on the moved line. Another writer then changes the anchored line, and the same kind of edit
// is rejected without changing the file.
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
/** A step answers one main-agent request; it may act (another writer) and read the conversation. */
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
    const main = !memoryAgent && tools.some((tool) => tool.function.name === "HashlineEdit");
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

const MODEL_ID = "local-hashline-fixture";
const LINES = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`);
let model: ScriptedModel;
let home: AcpHome;
let client: FakeAcpClient;
let server: Promise<void>;
let sessionId: string;
let filePath = "";
const asked: string[] = [];
/** The Read result the scripted model saw, kept for the second turn. */
let readDisplay = "";

const toolText = (body: Body, callId: string) => {
  const content = body.messages?.find((message) => message.role === "tool" && message.tool_call_id === callId)?.content;
  return typeof content === "string" ? content : JSON.stringify(content ?? "");
};

/** The anchor the model reads off the hashline display for the line with this text. */
function anchorFor(display: string, text: string): string {
  const match = new RegExp(`^(\\d+:[0-9a-z]{3})\\|${text}$`, "mu").exec(display);
  if (!match) throw new Error(`no hashline for ${text} in:\n${display}`);
  return match[1]!;
}

before(async () => {
  model = await startScriptedModel();
  home = await createAcpHome(model.port);
  const personalPath = home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!;
  const personal = JSON.parse(await readFile(personalPath, "utf8"));
  personal.config.providerConfigRules.providerRules[0].config.personalModelIds = [MODEL_ID];
  personal.config.defaultModelSelection.modelId = MODEL_ID;
  personal.config.modelConfigRules.providerModelRules = [
    { providerId: "fixture", modelId: MODEL_ID, config: { properties: { contextWindow: 131_072, promptProfile: "compact", editFormat: "hashline" } } },
  ];
  await writeFile(personalPath, JSON.stringify(personal));
  filePath = join(home.workspace, "notes.txt");
  await writeFile(filePath, `${LINES.join("\n")}\n`);
  client = new FakeAcpClient();
  client.onServerRequest = (request) => {
    const params = request.params as { toolCall?: { title?: string }; options: { optionId: string; kind: string }[] };
    asked.push(String(params.toolCall?.title ?? request.method));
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

async function prompt(text: string) {
  const response = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
}

test("the edit applies at the moved line after another writer inserted lines above", { timeout: 60_000 }, async () => {
  const start = model.requests.length;
  model.script.push(
    async () => ({ toolCall: { id: "read_1", name: "Read", arguments: { file_path: filePath } } }),
    async (body) => {
      readDisplay = toolText(body, "read_1");
      const anchor = anchorFor(readDisplay, "line 8");
      // Another writer inserts three lines at the top before the model's edit arrives.
      await writeFile(filePath, `inserted a\ninserted b\ninserted c\n${LINES.join("\n")}\n`);
      return { toolCall: { id: "edit_1", name: "HashlineEdit", arguments: { file_path: "notes.txt", edits: [{ action: "replace", anchor, content: "EIGHT" }] } } };
    },
    async () => ({ text: "Edited." }),
  );
  await prompt("Change line 8 to EIGHT");
  const offered = (model.requests[start]!.tools ?? []).map((tool) => tool.function.name);
  assert.ok(offered.includes("HashlineEdit"), offered.join(", "));
  assert.ok(offered.includes("Edit"), "Edit stays offered");
  assert.match(readDisplay, /^1:[0-9a-z]{3}\|line 1$/mu, "Read showed the hashline display");
  const lines = (await readFile(filePath, "utf8")).split("\n");
  assert.equal(lines[10], "EIGHT", "line 8 of the read is line 11 now");
  assert.deepEqual(lines.slice(0, 10), ["inserted a", "inserted b", "inserted c", ...LINES.slice(0, 7)]);
  assert.equal(lines[11], "line 9");
  const result = toolText(model.requests[start + 2]!, "edit_1");
  assert.match(result, /Applied 1 edit\(s\) to notes\.txt\./u);
  assert.match(result, /Anchors that had moved: 8:[0-9a-z]{3} → 11/u);
  assert.equal(asked.length, 1, "one edit approval");
});

test("the edit is rejected when another writer changed the anchored line", { timeout: 60_000 }, async () => {
  const start = model.requests.length;
  let before = "";
  model.script.push(
    async () => {
      // Another writer changes the line the model is about to edit.
      await writeFile(filePath, (await readFile(filePath, "utf8")).replace("line 9\n", "line 9 by someone else\n"));
      before = await readFile(filePath, "utf8");
      const anchor = anchorFor(readDisplay, "line 9");
      return { toolCall: { id: "edit_2", name: "HashlineEdit", arguments: { file_path: "notes.txt", edits: [{ action: "replace", anchor, content: "NINE" }] } } };
    },
    async () => ({ text: "It changed; I will read it again." }),
  );
  await prompt("Change line 9 to NINE");
  assert.equal(await readFile(filePath, "utf8"), before, "the file is unchanged");
  const result = toolText(model.requests[start + 1]!, "edit_2");
  assert.match(result, /No change was made to notes\.txt/u);
  assert.match(result, /Line 9:[0-9a-z]{3} changed or was removed since you read it/u);
  assert.match(result, /line 9 by someone else/u, "the current lines are shown for a retry");
});
