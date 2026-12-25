import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

/** Scripted normal turns; optional real native inference only for explicitly selected brief calls. */
export async function startBriefProvider(realBrief) {
  const model = await startFakeModel([]);
  const requests = [], modes = [], held = [];
  function answer(response, body, text, finish = "stop", usage = { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }) {
    if (response.destroyed) return;
    const base = { id: "brief-fixture", created: 1, model: body.model };
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: finish }], usage }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\n`);
    response.end("data: [DONE]\n\n");
  }
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks), body = JSON.parse(raw.toString("utf8") || "{}");
      const brief = body.messages?.some((message) => message.role === "system" && String(message.content).includes("summarizing what the assistant actually did"));
      if (!brief) {
        const upstream = await fetch(`http://127.0.0.1:${model.port}${request.url}`, { method: request.method, headers: { "content-type": "application/json" }, ...(raw.length ? { body: raw } : {}), signal: AbortSignal.timeout(45_000) });
        response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") });
        response.end(Buffer.from(await upstream.arrayBuffer()));
        return;
      }
      const mode = modes.shift() ?? "success";
      requests.push({ mode, model: body.model, tools: body.tools?.length ?? 0, maxTokens: body.max_tokens ?? body.max_completion_tokens, stream: body.stream, inputCharacters: body.messages.filter((message) => message.role === "user").map((message) => message.content).join("").length });
      assert.equal(body.tools?.length ?? 0, 0);
      if (mode === "hold") { held.push(() => answer(response, body, "LATE_RESULT_MUST_NOT_PUBLISH")); return; }
      if (mode === "failure") { response.writeHead(400, { "content-type": "application/json" }); response.end(JSON.stringify({ error: { message: "Deliberate fixture rejection", type: "invalid_request_error" } })); return; }
      if (mode === "real") {
        assert.ok(realBrief, "real native provider must be explicitly supplied");
        const result = await realBrief(body);
        answer(response, body, result.choices[0].message.content, result.choices[0].finish_reason, result.usage);
        return;
      }
      answer(response, body, mode === "invalid" ? "Wrong\nformat" : mode === "length" ? "Incomplete recap" : "Recorded the requested result without running tools.", mode === "length" ? "length" : "stop");
    } catch (error) {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { port: server.address().port, model, requests, modes, releaseHeld: () => { for (const done of held.splice(0)) done(); }, async close() { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); await model.close(); } };
}
