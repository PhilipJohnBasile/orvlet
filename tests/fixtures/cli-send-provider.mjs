// Scripted loopback provider. A held turn exposes production queue ordering without model inference.
import { createServer } from "node:http";
import { once } from "node:events";

export async function createSendFixtureProvider() {
  const turns = [];
  let release;
  let hold = false;
  const server = createServer((request, response) => {
    void handle(request, response).catch((error) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  async function handle(request, response) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (!String(request.url).includes("/chat/completions")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }),
      );
      return;
    }
    const user = body.messages?.filter((message) => message.role === "user").at(-1)?.content;
    const isTurn = Array.isArray(body.tools) && body.tools.length > 0;
    if (isTurn) turns.push({ user, body });
    const text = isTurn ? `Fixture reply: ${String(user)}` : "Fixture send task";
    const base = {
      id: "fixture",
      created: 1,
      model: "fixture-model",
      object: "chat.completion.chunk",
    };
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [
            { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta, finish_reason = null) =>
      response.write(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
      );
    if (isTurn && hold) {
      hold = false;
      send({ role: "assistant", content: "Held fixture turn. " });
      await new Promise((resolve) => {
        release = resolve;
        request.socket.once("close", resolve);
      });
      release = undefined;
    }
    send({ role: "assistant", content: text });
    send({}, "stop");
    response.write(
      `data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`,
    );
    response.end("data: [DONE]\n\n");
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: server.address().port,
    turns,
    holdNext() {
      hold = true;
    },
    release() {
      release?.();
    },
    isHeld() {
      return Boolean(release);
    },
    async close() {
      release?.();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
