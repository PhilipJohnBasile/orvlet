// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-append-only-reminders.test.ts
// (loads the built @orvlet/core: build it first after changes). Per-turn reminders are append-only
// (specs/anthropic-5x-compatibility.md "Per-turn reminders"): through the real protocol agent and a
// fake Anthropic Messages server on 127.0.0.1 that binds each thinking block to the exact wire
// prefix it answered (and rejects a replay after that prefix changed, as Claude 5.x does), the
// thinking of earlier turns is replayed in later turns, every request's history is a prefix of the
// next one (so prompt caches keep working), and the every-turn and capability-selection reminders
// are not repeated.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { FakeHost } from "./v4-host-harness.ts";

type Json = Record<string, unknown>;
type Step = { text: string } | { toolCall: { name: string; input: Json } };

const turnRequests: Json[] = [];
const rejections: string[] = [];
const script: Step[] = [];
let server: Server;
let home: AcpHome;
let host: FakeHost;
let agent: Promise<unknown>;

function strip(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(strip);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Json)
        .filter(([key]) => key !== "cache_control")
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, strip(entry)]),
    );
  }
  return value;
}

function prefixHash(body: Json, messageCount: number): string {
  const tools = ((body.tools as Json[] | undefined) ?? []).map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.input_schema }));
  const prefix = { system: body.system ?? null, tools, messages: (body.messages as unknown[]).slice(0, messageCount) };
  return createHash("sha256").update(JSON.stringify(strip(prefix))).digest("hex").slice(0, 24);
}

function boundThinkingRejection(body: Json): string | undefined {
  const messages = body.messages as Array<{ role: string; content: unknown }>;
  for (let i = 0; i < messages.length; i += 1) {
    const content = messages[i]!.content;
    if (messages[i]!.role !== "assistant" || !Array.isArray(content)) continue;
    for (let j = 0; j < content.length; j += 1) {
      const block = content[j] as Json;
      if (block.type !== "thinking") continue;
      if (String(block.signature).split(":")[1] !== prefixHash(body, i)) {
        return `messages.${i}.content.${j}: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation.`;
      }
    }
  }
  return undefined;
}

function answer(response: ServerResponse, body: Json, step: Step): void {
  const signature = `sig:${prefixHash(body, (body.messages as unknown[]).length)}`;
  const toolUse = "toolCall" in step;
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (event: string, data: Json) => response.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  send("message_start", { message: { id: `msg_${turnRequests.length}`, type: "message", role: "assistant", model: String(body.model), content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
  send("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "", signature: "" } });
  send("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "Thinking." } });
  send("content_block_delta", { index: 0, delta: { type: "signature_delta", signature } });
  send("content_block_stop", { index: 0 });
  if (toolUse) {
    send("content_block_start", { index: 1, content_block: { type: "tool_use", id: `toolu_${turnRequests.length}`, name: step.toolCall.name, input: {} } });
    send("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify(step.toolCall.input) } });
  } else {
    send("content_block_start", { index: 1, content_block: { type: "text", text: "" } });
    send("content_block_delta", { index: 1, delta: { type: "text_delta", text: step.text } });
  }
  send("content_block_stop", { index: 1 });
  send("message_delta", { delta: { stop_reason: toolUse ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
  send("message_stop", {});
  response.end();
}

before(async () => {
  server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    request.on("end", () => {
      if (!String(request.url).endsWith("/messages")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "fixture-model", type: "model" }] }));
        return;
      }
      const body = JSON.parse(raw) as Json;
      const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
      if (offersTools) turnRequests.push(body);
      const rejected = boundThinkingRejection(body);
      if (rejected) {
        rejections.push(rejected);
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: rejected } }));
        return;
      }
      answer(response, body, offersTools ? (script.shift() ?? { text: "Done." }) : { text: "Fixture title" });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  home = await createAcpHome(address.port, undefined, {
    apiExtra: { type: "anthropic-messages" },
    // The fixture model follows the Claude 5.x request rules through the user's setting.
    modelProperties: { promptProfile: "full", anthropicRequestRules: "5x" },
  });
  await writeFile(join(home.home, ".orvlet", "always-instructions.md"), "ALWAYS-MARKER: be concise.");
  host = new FakeHost();
  agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
});

after(async () => {
  host.input.end();
  await agent.catch(() => undefined);
  server.closeAllConnections();
  server.close();
  await home.cleanup();
});

function thinkingBlocks(body: Json): number {
  return (body.messages as Array<{ role: string; content: unknown }>)
    .filter((message) => message.role === "assistant" && Array.isArray(message.content))
    .flatMap((message) => message.content as Json[])
    .filter((block) => block.type === "thinking").length;
}

function occurrences(body: Json, marker: string): number {
  return JSON.stringify(body.messages).split(marker).length - 1;
}

test("earlier turns' thinking is replayed, and each request's history is a prefix of the next", { timeout: 90_000 }, async () => {
  const ack = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await host.subscribe(sessionId);
  script.push({ toolCall: { name: "Glob", input: { pattern: "*.md" } } }, { text: "Here is the plan." }, { text: "Hello." }, { text: "Bye." });
  await host.command("sendText", sessionId, { text: "Export the quarterly report as a PDF document." });
  await host.waitForAnswer(sessionId, "Here is the plan.", 30_000);
  await host.command("sendText", sessionId, { text: "Thanks, that is all." });
  await host.waitForAnswer(sessionId, "Hello.", 30_000);
  await host.command("sendText", sessionId, { text: "One more thing." });
  await host.waitForAnswer(sessionId, "Bye.", 30_000);

  const kept = turnRequests.map(thinkingBlocks);
  console.log(`thinking blocks replayed per request: ${JSON.stringify(kept)}; rejected replays: ${rejections.length}`);
  assert.equal(rejections.length, 0, "no replayed thinking was rejected");
  assert.deepEqual(kept, [0, 1, 2, 3], "every earlier reply's thinking is replayed");
  for (let index = 1; index < turnRequests.length; index += 1) {
    const previous = strip(turnRequests[index - 1]!.messages) as unknown[];
    const next = strip(turnRequests[index]!.messages) as unknown[];
    assert.deepEqual(next.slice(0, previous.length), previous, `request ${index - 1}'s history is a prefix of request ${index}'s`);
    assert.deepEqual(strip(turnRequests[index]!.system), strip(turnRequests[0]!.system));
  }
  const last = turnRequests.at(-1)!;
  assert.equal(occurrences(last, "ALWAYS-MARKER"), 1, "the every-turn instructions are not repeated while unchanged");
  assert.equal(occurrences(last, "Selected for this request"), 1, "the first turn's selection stays where it was sent");
});

test("thinking digests survive a restart: the reloaded session replays earlier thinking", { timeout: 120_000 }, async () => {
  // Runtime-only reminders are not stored (specs/anthropic-5x-compatibility.md "Per-turn reminders"),
  // so this session has none: the reload then rebuilds exactly the history that was sent.
  await rm(join(home.home, ".orvlet", "always-instructions.md"), { force: true });
  const ack = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await host.subscribe(sessionId);
  const start = turnRequests.length;
  script.push({ toolCall: { name: "Glob", input: { pattern: "*.txt" } } }, { text: "Listed." }, { text: "Noted." });
  await host.command("sendText", sessionId, { text: "List the text files." });
  await host.waitForAnswer(sessionId, "Listed.", 30_000);
  await host.command("sendText", sessionId, { text: "Thanks." });
  await host.waitForAnswer(sessionId, "Noted.", 30_000);
  assert.deepEqual(turnRequests.slice(start).map(thinkingBlocks), [0, 1, 2]);

  // A new agent process on the same storage reloads the session through the history hydrator.
  host.input.end();
  await agent.catch(() => undefined);
  host = new FakeHost();
  agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
  await host.subscribe(sessionId);
  const reloadStart = turnRequests.length;
  script.push({ text: "After the restart." });
  await host.command("sendText", sessionId, { text: "Still there?" });
  await host.waitForAnswer(sessionId, "After the restart.", 30_000);
  const reloaded = turnRequests[reloadStart]!;
  console.log(`after the reload the request replays ${thinkingBlocks(reloaded)} of 3 thinking blocks; rejected replays: ${rejections.length}`);
  assert.equal(rejections.length, 0);
  assert.equal(thinkingBlocks(reloaded), 3, "every earlier thinking block is replayed after the reload");
});
