// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-token-confidence-row1196.test.ts
// A scripted local Chat Completions stream carries per-token entropy through the real runtime into
// the v4 assistant row; no model download or native engine build is needed for this boundary test.
import "../../../../../tests/helpers/scratch-process-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { createAcpHome } from "./acp-harness.ts";
import { FakeHost, textOf, type Model, type RecordedRequest } from "./protocol-host-harness.ts";

async function startMetricModel(): Promise<Model> {
  const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
  const model: Model = {
    port: 0,
    script: [],
    requests: [],
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
  const server: Server = createServer((request, response) => {
    void handle(request, response).catch(() => response.destroy());
  });
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
    const tools: string[] = Array.isArray(body.tools) ? body.tools.map((tool: any) => tool.function?.name ?? "") : [];
    if (tools.length === 0 || !body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "Fixture title" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
      return;
    }
    model.requests.push({ messages: (body.messages as RecordedRequest["messages"]) ?? [], tools, ...(Object.hasOwn(body, "logprobs") ? { logprobs: body.logprobs } : {}) });
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.flushHeaders();
    let open = true;
    request.socket.once("close", () => (open = false));
    const parts = [
      "Each ", "careful ", "observer ", "records ", "a ", "different ", "constellation ", "beside ",
      "the ", "quiet ", "harbor ", "before ", "morning ", "light ", "reaches ", "land.",
    ];
    for (const part of parts) {
      if (!open) return;
      response.write(`data: ${JSON.stringify({
        ...base,
        choices: [{
          index: 0,
          delta: { role: "assistant", content: part },
          logprobs: { content: [{ token: part, logprob: Math.log(0.9), entropy: 0.1, bytes: null, top_logprobs: [] }] },
          finish_reason: null,
        }],
      })}\n\n`);
      await new Promise((done) => setTimeout(done, 30));
    }
    if (!open) return;
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  model.port = address.port;
  return model;
}

test("loop monitor streams entropy, rolling confidence, and perplexity into the assistant transcript row", { timeout: 60_000 }, async (t) => {
  const model = await startMetricModel();
  const home = await createAcpHome(model.port);
  await writeFile(
    join(home.home, ".orvlet", "stream-rules.json"),
    JSON.stringify({ version: 1, rules: [], loopMonitor: { enabled: true, action: "flag", threshold: 0.5 } }),
  );
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
  t.after(async () => {
    host.input.end();
    await agent.catch(() => undefined);
    await model.close();
    await home.cleanup();
  });

  const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
  assert.equal(created.status, "accepted", JSON.stringify(created));
  const sessionId = (created.result as { sessionId: string }).sessionId;
  const subscribed = await host.call("v4/conversation/subscribe", {
    topic: `conversation/${sessionId}`,
    connectionId: `test-${sessionId}`,
    clientMode: "desktop-continuous",
  });
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
  const sent = await host.command("sendText", sessionId, { text: "Explain" });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await host.waitFor(() => model.requests.length === 1, 30_000, "one streamed model request");
  await host.waitFor(
    () => {
      const turnStarted = host.frames.some((wire) => {
        if (wire.topic !== `conversation/${sessionId}`) return false;
        const deltas = ((wire as { frame?: { payload?: { deltas?: unknown[] } } }).frame?.payload?.deltas ?? []) as Array<{
          op?: string;
          patch?: { control?: { canStop?: boolean } };
        }>;
        return deltas.some((delta) => delta.op === "state.updated" && delta.patch?.control?.canStop === true);
      });
      return turnStarted && host.control(sessionId)?.canStop === false;
    },
    30_000,
    "the transcript turn to finish",
  );

  assert.equal(model.requests[0]?.logprobs, true);
  const assistant = host.rows(sessionId).find((row) => row.kind === "assistantText");
  assert.ok(assistant, "assistant row was projected");
  assert.match(String(assistant.text), /different constellation/u);
  const metrics = assistant.tokenMetrics as { tokens?: number; confidence?: number; entropy?: number; perplexity?: number } | undefined;
  assert.ok(metrics, "the row carries the streamed summary");
  assert.ok((metrics.tokens ?? 0) >= 8);
  assert.ok(Math.abs((metrics.confidence ?? 0) - 0.9) < 1e-9);
  assert.ok(Math.abs((metrics.entropy ?? 0) - 0.1) < 1e-9);
  assert.ok(Math.abs((metrics.perplexity ?? 0) - (1 / 0.9)) < 1e-9);
  assert.match(textOf(model.requests[0]!.messages.at(-1)?.content), /Explain/u);
});

test("an interrupted assistant row drops live token metrics", () => {
  const projection = new ProductProjection("session-row-1196", "epoch");
  let sequenceNumber = 0;
  const apply = (type: string, payload: Record<string, unknown>) => {
    sequenceNumber += 1;
    projection.applyEvent({
      id: `event-${sequenceNumber}`,
      sessionId: "session-row-1196",
      turnId: "turn-row-1196",
      type,
      timestamp: new Date(1_790_000_000_000 + sequenceNumber * 1_000),
      traceId: "trace-row-1196",
      sequenceNumber,
      payload,
    } as unknown as SessionEvent);
  };

  apply(SessionEventType.TurnStarted, { turnNumber: 1, input: "Explain", messageId: "user-row-1196" });
  apply(SessionEventType.ModelStreaming, {
    kind: "text_start",
    delta: "",
    done: false,
    assistantMessageId: "assistant-row-1196",
    partId: "part-row-1196",
  });
  apply(SessionEventType.ModelStreaming, {
    kind: "text_delta",
    delta: "Partial answer",
    done: false,
    assistantMessageId: "assistant-row-1196",
    partId: "part-row-1196",
    tokenMetrics: { tokens: 8, confidence: 0.9, entropy: 0.1, perplexity: 1 / 0.9 },
  });
  assert.ok(projection.getSnapshot().rows.window.some((row) => row.kind === "assistantText" && row.tokenMetrics));

  apply(SessionEventType.TurnError, {
    error: { type: "MODEL_ERROR", message: "The provider failed.", retryable: true },
    turnPhase: "model",
  });
  const assistant = projection.getSnapshot().rows.window.find((row) => row.kind === "assistantText");
  assert.ok(assistant);
  assert.equal(assistant.state, "interrupted");
  assert.equal("tokenMetrics" in assistant, false);

  const ruleProjection = new ProductProjection("session-rule-row-1196", "epoch");
  let ruleSequenceNumber = 0;
  const applyRule = (type: string, payload: Record<string, unknown>) => {
    ruleSequenceNumber += 1;
    ruleProjection.applyEvent({
      id: `rule-event-${ruleSequenceNumber}`,
      sessionId: "session-rule-row-1196",
      turnId: "turn-rule-row-1196",
      type,
      timestamp: new Date(1_790_000_000_000 + ruleSequenceNumber * 1_000),
      traceId: "trace-rule-row-1196",
      sequenceNumber: ruleSequenceNumber,
      payload,
    } as unknown as SessionEvent);
  };
  applyRule(SessionEventType.TurnStarted, { turnNumber: 1, input: "Explain", messageId: "user-rule-row-1196" });
  applyRule(SessionEventType.ModelStreaming, {
    kind: "text_delta",
    delta: "Discard this partial output",
    done: false,
    assistantMessageId: "assistant-rule-row-1196",
    partId: "part-rule-row-1196",
    tokenMetrics: { tokens: 8, confidence: 0.9, entropy: 0.1, perplexity: 1 / 0.9 },
  });
  applyRule(SessionEventType.StreamRuleFired, {
    ruleId: "rule-1196",
    ruleName: "fixture",
    source: "user",
    attempt: 1,
    maxRetries: 1,
    excerpt: "Discard this partial output",
    assistantMessageId: "assistant-rule-row-1196",
  });
  const discarded = ruleProjection.getSnapshot().rows.window.find((row) => row.kind === "assistantText");
  assert.ok(discarded);
  assert.equal(discarded.state, "interrupted");
  assert.equal(discarded.text, "");
  assert.equal("tokenMetrics" in discarded, false);
});
