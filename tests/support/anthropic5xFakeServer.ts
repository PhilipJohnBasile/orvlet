// A fake Anthropic Messages server on 127.0.0.1 that behaves as the 5.x notes describe
// (specs/anthropic-5x-compatibility.md "What the API does"). It records every request and rejects
// forced tool_choice, thinking enabled/disabled, between_tools on another model and block_binding
// with between_tools; it binds each thinking block of Fable 5.1, Opus 5.5 and Sonnet 5.5 to the wire
// prefix it answered and rejects a changed prefix, or drops the block under the
// thinking-binding-controls beta with drop_block (the failing block and every later thinking block);
// it drops another model's blocks silently; under that beta it reports what it dropped in
// `input_transformations` (on `message_start` when streaming, top level otherwise), as the
// preserved-thinking documentation describes; it answers GET /v1/models; and it checks tool_addition
// blocks. It is a fixture: it never stands in for the real API in acceptance.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";

type Json = Record<string, unknown>;

export interface FakeAnthropicScripted {
  text?: string;
  toolCall?: { name: string; input: Json };
}

export interface FakeAnthropicRecorded {
  body: Json;
  headers: IncomingHttpHeaders;
  /** Thinking blocks the server dropped (drop_block) before the model read them. */
  dropped: number;
  /** `input_transformations` as the API reports them; undefined without the binding-controls beta. */
  transformations?: FakeAnthropicTransformation[];
}

export interface FakeAnthropicTransformation {
  type: "thinking_dropped";
  path: string;
  reason: "prefix_binding_mismatch" | "model_binding_mismatch";
}

export interface FakeAnthropic5xServer {
  /** `http://127.0.0.1:<port>` */
  readonly origin: string;
  /** `http://127.0.0.1:<port>/v1` */
  readonly baseUrl: string;
  readonly requests: FakeAnthropicRecorded[];
  /** Replies, in order; an empty script answers "Done.". */
  readonly script: FakeAnthropicScripted[];
  close(): void;
}

const FIVE_X = /claude-(?:fable|mythos|opus|sonnet)-5[.-][1-9]/;
const PREFIX_CHECKED = /claude-(?:fable-5[.-]1|opus-5[.-]5|sonnet-5[.-]5)/;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Json)
        .filter(([key]) => key !== "cache_control")
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  }
  return value;
}

function wirePrefixHash(body: Json, messageCount: number): string {
  const tools = ((body.tools as Json[] | undefined) ?? []).map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.input_schema, defer_loading: tool.defer_loading ?? null }));
  const prefix = { system: body.system ?? null, tools, messages: (body.messages as unknown[]).slice(0, messageCount) };
  return createHash("sha256").update(JSON.stringify(canonical(prefix))).digest("hex").slice(0, 24);
}

function error400(message: string): { status: 400; message: string } {
  return { status: 400, message };
}

/** The 400 the API would return, or undefined; counts blocks dropped under drop_block. */
function check(body: Json, headers: IncomingHttpHeaders, recorded: FakeAnthropicRecorded): { status: 400; message: string } | undefined {
  const model = String(body.model);
  // A local distill named after Claude is an ordinary model.
  if (!FIVE_X.test(model) || model.includes("distill")) return undefined;
  const toolChoice = body.tool_choice as Json | undefined;
  if (toolChoice && (toolChoice.type === "any" || toolChoice.type === "tool")) {
    return error400('tool_choice: type "tool" and "any" are not supported for this model.');
  }
  const thinking = body.thinking as Json | undefined;
  if (thinking?.type === "enabled" || thinking?.type === "disabled") {
    return error400(`"thinking.type.${String(thinking.type)}" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.`);
  }
  if (thinking?.type === "between_tools" && !/sonnet-5[.-]5/.test(model)) {
    return error400('"thinking.type.between_tools" is not supported for this model.');
  }
  const betas = String(headers["anthropic-beta"] ?? "").split(",").map((beta) => beta.trim());
  const reports = betas.includes("thinking-binding-controls-2026-08-01");
  if (reports) recorded.transformations = [];
  const report = (path: string, reason: FakeAnthropicTransformation["reason"]) => recorded.transformations?.push({ type: "thinking_dropped", path, reason });
  // After the first block dropped for a changed prefix, every later thinking block is dropped too.
  let droppingFromHere = false;
  const binding = (thinking?.block_binding as Json | undefined)?.prefix_mismatch_behavior;
  if (binding !== undefined) {
    if (!betas.includes("thinking-binding-controls-2026-08-01")) return error400("thinking.block_binding: requires the thinking-binding-controls-2026-08-01 beta.");
    if (thinking?.type !== "adaptive") return error400("thinking.block_binding: works only with thinking.type adaptive.");
  }
  const tools = (body.tools as Json[] | undefined) ?? [];
  const messages = body.messages as Array<{ role: string; content: unknown }>;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (message.role === "system") {
      if (i === 0 || messages[i - 1]!.role !== "user" || (i + 1 < messages.length && messages[i + 1]!.role !== "assistant")) {
        return error400(`messages.${i}: a system message must follow a user turn and precede an assistant turn.`);
      }
      for (const block of message.content as Json[]) {
        if (block.type !== "tool_addition") continue;
        if (!betas.includes("mid-conversation-tool-changes-2026-07-01")) return error400("tool_addition requires the mid-conversation-tool-changes-2026-07-01 beta.");
        const name = (block.tool as Json).name;
        if (!tools.some((tool) => tool.name === name && tool.defer_loading === true)) return error400(`tool_addition names ${String(name)}, which is not a deferred tool.`);
      }
    }
    if (message.role !== "assistant" || !Array.isArray(message.content) || !PREFIX_CHECKED.test(model)) continue;
    for (let j = 0; j < message.content.length; j += 1) {
      const block = message.content[j] as Json;
      if (block.type !== "thinking") continue;
      const [, producer, hash] = String(block.signature ?? "").split(":");
      // A block from another model is dropped without an error.
      if (producer !== model) {
        report(`messages.${i}.content.${j}`, "model_binding_mismatch");
        continue;
      }
      if (!droppingFromHere && hash === wirePrefixHash(body, i)) continue;
      if (binding === "drop_block") {
        droppingFromHere = true;
        recorded.dropped += 1;
        report(`messages.${i}.content.${j}`, "prefix_binding_mismatch");
        continue;
      }
      return error400(`messages.${i}.content.${j}: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation. Remove the block, or set \`thinking.block_binding.prefix_mismatch_behavior\` to "drop_block".`);
    }
  }
  return undefined;
}

function reply(response: ServerResponse, body: Json, next: FakeAnthropicScripted, sequence: number, transformations?: FakeAnthropicTransformation[]): void {
  const model = String(body.model);
  const reported = transformations ? { input_transformations: transformations } : {};
  const signature = `sig:${model}:${wirePrefixHash(body, (body.messages as unknown[]).length)}`;
  const usage = { input_tokens: 10, output_tokens: 5 };
  const stopReason = next.toolCall ? "tool_use" : "end_turn";
  if (body.stream !== true) {
    const content: Json[] = [{ type: "thinking", thinking: "Thinking.", signature }];
    if (next.text) content.push({ type: "text", text: next.text });
    if (next.toolCall) content.push({ type: "tool_use", id: `toolu_${sequence}`, name: next.toolCall.name, input: next.toolCall.input });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ id: `msg_${sequence}`, type: "message", role: "assistant", model, content, stop_reason: stopReason, stop_sequence: null, usage, ...reported }));
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (event: string, data: Json) => response.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  send("message_start", { message: { id: `msg_${sequence}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 }, ...reported } });
  let index = 0;
  send("content_block_start", { index, content_block: { type: "thinking", thinking: "", signature: "" } });
  send("content_block_delta", { index, delta: { type: "thinking_delta", thinking: "Thinking." } });
  send("content_block_delta", { index, delta: { type: "signature_delta", signature } });
  send("content_block_stop", { index });
  if (next.text) {
    index += 1;
    send("content_block_start", { index, content_block: { type: "text", text: "" } });
    send("content_block_delta", { index, delta: { type: "text_delta", text: next.text } });
    send("content_block_stop", { index });
  }
  if (next.toolCall) {
    index += 1;
    send("content_block_start", { index, content_block: { type: "tool_use", id: `toolu_${sequence}`, name: next.toolCall.name, input: {} } });
    send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(next.toolCall.input) } });
    send("content_block_stop", { index });
  }
  send("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } });
  send("message_stop", {});
  response.end();
}

export async function startFakeAnthropic5xServer(): Promise<FakeAnthropic5xServer> {
  const requests: FakeAnthropicRecorded[] = [];
  const script: FakeAnthropicScripted[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    request.on("end", () => {
      if (request.method !== "POST" || !String(request.url).endsWith("/messages")) {
        // Model metadata (GET /v1/models, /v1/models/<id>): enough for a client that lists models.
        response.writeHead(200, { "content-type": "application/json", "request-id": `req_fake_${requests.length}` });
        response.end(JSON.stringify({ data: [{ id: "claude-sonnet-5-5", type: "model", display_name: "Fake" }], has_more: false }));
        return;
      }
      const body = JSON.parse(raw) as Json;
      const recorded: FakeAnthropicRecorded = { body, headers: request.headers, dropped: 0 };
      requests.push(recorded);
      const failure = check(body, request.headers, recorded);
      if (failure) {
        response.writeHead(failure.status, { "content-type": "application/json" });
        response.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: failure.message } }));
        return;
      }
      reply(response, body, script.shift() ?? { text: "Done." }, requests.length, recorded.transformations);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The fake Anthropic server has no TCP address.");
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    baseUrl: `${origin}/v1`,
    requests,
    script,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
