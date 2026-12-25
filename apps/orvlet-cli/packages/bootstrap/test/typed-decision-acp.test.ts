// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/typed-decision-acp.test.ts
// (the runtime is loaded from the built @orvlet/core package: build it first after core changes).
// `/decide` end to end (specs/typed-decisions.md): a real ACP session, the real provider adapter and a
// scripted OpenAI-compatible server on 127.0.0.1. The decision request carries the answer schema and
// the attached image; an answer outside the options fails after exactly one request.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test, { after, before } from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient, type AcpHome } from "./acp-harness.ts";

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

let home: AcpHome;
let client: FakeAcpClient;
let agent: Promise<void>;
const server = createServer((request, response) => void handle(request, response));
const decisionBodies: Record<string, unknown>[] = [];
const replies: string[] = [];

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
  if (!String(request.url).includes("/chat/completions")) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
    return;
  }
  const messages = body.messages as { role: string; content: unknown }[];
  const isDecision = messages.some(
    (message) => message.role === "system" && String(message.content).startsWith("You make one decision."),
  );
  const text = isDecision ? (replies.shift() ?? "{}") : "Fixture title";
  if (isDecision) decisionBodies.push(body);
  const base = { id: "fixture", created: 1, model: "fixture-model" };
  if (!body.stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
    );
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    response.write(
      `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
    );
  chunk({ role: "assistant", content: text });
  chunk({}, "stop");
  response.end("data: [DONE]\n\n");
}

before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  home = await createAcpHome(port, undefined, {
    modelProperties: {
      supportsJsonSchemaOutput: true,
      inputFormat: { supportsText: true, supportsImage: true },
    },
  });
  client = new FakeAcpClient();
  agent = runOrvletAcpAgent({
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
  await agent;
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  await home.cleanup();
});

function agentText(sessionId: string): string {
  return client
    .updates(sessionId)
    .filter((update) => update.sessionUpdate === "agent_message_chunk")
    .map((update) => (update.content as { text?: string }).text ?? "")
    .join("");
}

test("/decide asks the task's model with the answer schema and the attached image", { timeout: 60_000 }, async () => {
  const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
  assert.equal(created.error, undefined, JSON.stringify(created.error));
  const sessionId = (created.result as { sessionId: string }).sessionId;

  replies.push('{"answer": "error dialog"}');
  const response = await client.call("session/prompt", {
    sessionId,
    prompt: [
      { type: "text", text: "/decide What does the screenshot show? -- login form | error dialog | empty page" },
      { type: "image", mimeType: "image/png", data: PNG_1X1 },
    ],
  });
  assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
  assert.equal(decisionBodies.length, 1, "one decision request");
  const body = decisionBodies[0]!;
  assert.equal(Array.isArray(body.tools) && (body.tools as unknown[]).length > 0, false, "no tools are offered");
  const format = body.response_format as { type: string; json_schema?: { schema?: unknown } } | undefined;
  assert.equal(format?.type, "json_schema", JSON.stringify(body.response_format));
  assert.deepEqual((format!.json_schema!.schema as { properties: unknown }).properties, {
    answer: { enum: ["login form", "error dialog", "empty page"] },
  });
  const user = (body.messages as { role: string; content: unknown }[]).find((message) => message.role === "user")!;
  const parts = user.content as { type: string; image_url?: { url: string } }[];
  assert.ok(parts.some((part) => part.type === "image_url" && part.image_url!.url.startsWith("data:image/png")), "the image is sent");
  await client.waitFor(() => agentText(sessionId).includes('Decision on "What does the screenshot show?": error dialog (fixture/fixture-model)'));
});

test("an answer outside the options fails after exactly one request", { timeout: 60_000 }, async () => {
  const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
  const sessionId = (created.result as { sessionId: string }).sessionId;
  const before = decisionBodies.length;
  replies.push('{"answer": "maybe"}');
  const response = await client.call("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "/decide Ship today? -- yes/no" }],
  });
  assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
  assert.equal(decisionBodies.length, before + 1, "no hidden retry");
  const format = decisionBodies.at(-1)!.response_format as { json_schema: { schema: { properties: unknown } } };
  assert.deepEqual(format.json_schema.schema.properties, { answer: { enum: [true, false] } });
  await client.waitFor(() => /Decision failed: The answer is not one of the options\./u.test(agentText(sessionId)));
});

test("a /decide with one option or a duplicate ends with the usage line and sends nothing", { timeout: 60_000 }, async () => {
  const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
  const sessionId = (created.result as { sessionId: string }).sessionId;
  const before = decisionBodies.length;
  await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "/decide Which? -- only" }] });
  await client.waitFor(() => /Decision failed: A decision needs 2 to 64 options \(got 1\)\. Usage: \/decide/u.test(agentText(sessionId)));
  await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "/decide Which? -- a | a" }] });
  await client.waitFor(() => /listed twice\. Usage: \/decide/u.test(agentText(sessionId)));
  assert.equal(decisionBodies.length, before);
});

test("a malformed /decide explains the usage and sends nothing", { timeout: 60_000 }, async () => {
  const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
  const sessionId = (created.result as { sessionId: string }).sessionId;
  const before = decisionBodies.length;
  const response = await client.call("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "/decide Which one?" }],
  });
  assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
  assert.equal(decisionBodies.length, before);
  await client.waitFor(() => agentText(sessionId).includes("Decision failed: Usage: /decide"));
});


test("long context and images use the public decision request and experimental notice", { timeout: 60_000 }, async () => {
  const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
  assert.equal(created.error, undefined, JSON.stringify(created.error));
  const sessionId = (created.result as { sessionId: string }).sessionId;
  const context = "context-sentinel " + "x".repeat(33_000) + " -- this | is data";
  const before = decisionBodies.length;
  replies.push('{"answer":"cat"}');
  const response = await client.call("session/prompt", { sessionId, prompt: [
    { type: "text", text: `/decide Choose the animal -- cat | dog\n\nContext:\n${context}` },
    { type: "image", mimeType: "image/png", data: PNG_1X1 },
  ] });
  assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
  assert.equal(decisionBodies.length, before + 1, "one decision request, no hidden retry");
  const body = decisionBodies.at(-1)!;
  const user = (body.messages as { role: string; content: unknown }[]).find(message => message.role === "user")!;
  const parts = user.content as { type: string; text?: string; image_url?: { url: string } }[];
  assert.ok(parts.some(part => part.type === "text" && part.text!.includes(context)), "full context reaches the selected model");
  assert.ok(parts.some(part => part.type === "image_url" && part.image_url!.url.startsWith("data:image/png")));
  await client.waitFor(() => agentText(sessionId).includes("[experimental: image input and long context; no confidence reported by this provider]"));
});
