// A scripted OpenAI Responses server on 127.0.0.1 for row 1501 acceptance runs
// (specs/model-capability-lifecycle.md "Tools on the wire"). It streams native items the way the
// Responses API does (apply_patch_call, shell_call with its done event sent twice, custom_tool_call),
// answers follow-ups that carry an *_output item with text, lists its models on GET /v1/models, and
// records every request body. It is a protocol-faithful stand-in for a provider, not OpenAI's service.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";

type Item = Record<string, unknown>;

export interface NativeResponsesServer {
  readonly port: number;
  readonly requests: Array<{ model: string; body: Record<string, unknown> }>;
  /** Model listing requests (the availability check), by path. */
  readonly listings: string[];
  close(): void;
}

function lastUserText(input: Item[]): string {
  for (const item of [...input].reverse()) {
    if (item.role !== "user") continue;
    const content = item.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map((part) => String((part as Item).text ?? "")).join(" ");
  }
  return "";
}

/** Model ids the server lists; the run decides which models a provider "offers" today. */
export async function startNativeResponsesServer(options: { listedModels?: readonly string[] } = {}): Promise<NativeResponsesServer> {
  const requests: NativeResponsesServer["requests"] = [];
  const listings: string[] = [];
  let callCounter = 0;
  const text = (value: string): Item => ({ type: "message", id: `msg_${requests.length}`, text: value });

  function respond(body: Record<string, unknown>): Item[] {
    const input = (body.input as Item[] | undefined) ?? [];
    const tools = (body.tools as Item[] | undefined) ?? [];
    if (tools.length === 0) return [text("Fixture title")];
    const last = input.at(-1);
    if (last && String(last.type ?? "").endsWith("_output")) return [text(`DONE after ${String(last.type)}`)];
    const user = lastUserText(input);
    const id = () => `call_${++callCounter}`;
    if (user.includes("NATIVE_EDIT")) {
      return [
        { type: "apply_patch_call", id: "apc_edit", call_id: id(), status: "completed", operation: { type: "update_file", path: "notes.txt", diff: "@@\n-alpha\n+beta\n" } },
        { type: "shell_call", id: "sh_edit", call_id: id(), status: "completed", action: { commands: ["pwd > where.txt", "echo ran >> runs.txt", "cat notes.txt"] }, __repeatDone: true },
      ];
    }
    if (user.includes("NATIVE_DENY")) {
      return [{ type: "shell_call", id: "sh_deny", call_id: id(), status: "completed", action: { commands: ["touch denied.txt"] } }];
    }
    if (user.includes("NATIVE_CANCEL")) {
      return [{ type: "shell_call", id: "sh_cancel", call_id: id(), status: "completed", action: { commands: ["touch cancelled.txt"] } }];
    }
    if (user.includes("GRAMMAR_EDIT")) {
      return [
        {
          type: "custom_tool_call",
          id: "ctc_grammar",
          call_id: id(),
          status: "completed",
          name: "ApplyPatch",
          input: "*** Begin Patch\n*** Add File: grammar.md\n+written through the grammar tool\n*** End Patch\n",
        },
      ];
    }
    return [text("PLAIN")];
  }

  function events(output: Item[]): Item[] {
    const list: Item[] = [{ type: "response.created", response: { id: `resp_${requests.length}`, created_at: 1_760_000_000, model: "m" } }];
    output.forEach((item, index) => {
      const repeat = item.__repeatDone === true;
      delete item.__repeatDone;
      if (item.type === "message") {
        const messageId = String(item.id);
        list.push({ type: "response.output_item.added", output_index: index, item: { type: "message", id: messageId, role: "assistant", status: "in_progress", content: [] } });
        list.push({ type: "response.output_text.delta", item_id: messageId, delta: String(item.text) });
        list.push({
          type: "response.output_item.done",
          output_index: index,
          item: { type: "message", id: messageId, role: "assistant", status: "completed", content: [{ type: "output_text", text: String(item.text), annotations: [] }] },
        });
        return;
      }
      const added = { ...item, status: "in_progress" } as Item;
      if (item.type === "custom_tool_call") delete added.status;
      list.push({ type: "response.output_item.added", output_index: index, item: added });
      list.push({ type: "response.output_item.done", output_index: index, item });
      if (repeat) list.push({ type: "response.output_item.done", output_index: index, item });
    });
    list.push({ type: "response.completed", response: { incomplete_details: null, usage: { input_tokens: 50, output_tokens: 10 } } });
    return list;
  }

  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      listings.push(String(request.url));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: (options.listedModels ?? []).map((id) => ({ id, object: "model", owned_by: "fixture" })) }));
      return;
    }
    const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>) : {};
    if (!request.url?.endsWith("/responses")) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: `unexpected ${request.url}` } }));
      return;
    }
    requests.push({ model: String(body.model), body });
    const output = respond(body);
    if (body.stream === true) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of events(output)) response.write(`data: ${JSON.stringify(event)}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    const message = output.find((item) => item.type === "message");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        id: `resp_${requests.length}`,
        created_at: 1_760_000_000,
        model: String(body.model),
        output: [{ type: "message", id: "msg_json", role: "assistant", status: "completed", content: [{ type: "output_text", text: String(message?.text ?? "Fixture title"), annotations: [] }] }],
        usage: { input_tokens: 10, output_tokens: 2 },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as { port: number }).port,
    requests,
    listings,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
