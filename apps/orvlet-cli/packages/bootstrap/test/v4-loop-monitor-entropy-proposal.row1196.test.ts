// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-loop-monitor-entropy-proposal.row1196.test.ts
// Row 1196 (specs/loop-monitor.md, "Detection and actions"): a step the loop monitor stops on the
// entropy branch is discarded together with every tool call it had already proposed. The scripted
// OpenAI-compatible stream proposes a Read call FIRST (a tool the runtime may start while the step still streams) (complete arguments, the worst case for
// streaming tool execution) and then repeats a phrase with normalized entropy 0.02 and sure
// chosen-token probabilities, so only the entropy branch can fire. The session runs in yolo mode:
// if the proposal were admitted it would run without asking and its result would reach the next request. Assertions are about the
// file system, the permission requests, the rows the agent published and the requests the model
// received.
import "../../../../../tests/helpers/scratch-process-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { FakeHost, textOf, type RecordedRequest } from "./protocol-host-harness.ts";

interface ScriptedStep {
  /** A Read proposal streamed before any text. */
  proposal?: { id: string; path: string };
  parts: string[];
  entropy?: number;
  logprob: number;
}

const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
const requests: RecordedRequest[] = [];
const script: ScriptedStep[] = [];
const PROPOSED = "proposed-by-discarded-step.txt";
const MARKER = "marker-text-only-a-read-returns";
let server: Server;
let port = 0;
let home: AcpHome;

async function handle(request: IncomingMessage, response: ServerResponse) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  const tools: string[] = Array.isArray(body.tools) ? body.tools.map((tool: { function?: { name?: string } }) => tool.function?.name ?? "") : [];
  if (tools.length === 0 || !body.stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Fixture title" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    return;
  }
  requests.push({ messages: body.messages ?? [], tools, ...("logprobs" in body ? { logprobs: body.logprobs } : {}) });
  const step = script.shift() ?? { parts: ["Done."], logprob: Math.log(0.95) };
  const send = (choice: Record<string, unknown>) => response.write(`data: ${JSON.stringify({ ...base, choices: [choice] })}\n\n`);
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.flushHeaders();
  let open = true;
  request.socket.once("close", () => (open = false));
  if (step.proposal) {
    send({
      index: 0,
      delta: { role: "assistant", tool_calls: [{ index: 0, id: step.proposal.id, type: "function", function: { name: "Read", arguments: JSON.stringify({ file_path: join(home.workspace, step.proposal.path) }) } }] },
      finish_reason: null,
    });
    await new Promise((done) => setTimeout(done, 60));
  }
  for (const part of step.parts) {
    if (!open) return;
    send({
      index: 0,
      delta: { role: "assistant", content: part },
      logprobs: { content: [{ token: part, logprob: step.logprob, ...(step.entropy === undefined ? {} : { entropy: step.entropy }), bytes: null, top_logprobs: [] }] },
      finish_reason: null,
    });
    await new Promise((done) => setTimeout(done, 30));
  }
  if (!open) return;
  send({ index: 0, delta: {}, finish_reason: step.proposal ? "tool_calls" : "stop" });
  response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
  response.end("data: [DONE]\n\n");
}

before(async () => {
  server = createServer((request, response) => void handle(request, response).catch(() => response.destroy()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as { port: number }).port;
  home = await createAcpHome(port);
  await writeFile(join(home.workspace, PROPOSED), `${MARKER}\n`);
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  await home.cleanup();
});

const LOOP = Array.from({ length: 24 }, () => "the same line again. ");
const SURE = Math.log(0.95);
const requestText = (request: RecordedRequest) => request.messages.map((message) => textOf(message.content)).join("\n");

async function withMonitor(action: "stop" | "flag", run: (host: FakeHost) => Promise<void>): Promise<void> {
  // threshold 0.05: chosen-token confidence (0.95) is far above it, so only entropy can fire.
  await writeFile(join(home.home, ".orvlet", "stream-rules.json"), JSON.stringify({ version: 1, rules: [], loopMonitor: { enabled: true, action, threshold: 0.05 } }));
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
  try {
    await run(host);
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
  }
}

async function runTurn(host: FakeHost, text: string, expectedRequests: number): Promise<string> {
  const ack = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  const subscribed = await host.call("v4/conversation/subscribe", { topic: `conversation/${sessionId}`, connectionId: `test-${sessionId}`, clientMode: "desktop-continuous" });
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
  const before = requests.length;
  const sent = await host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await host.waitFor(() => requests.length >= before + expectedRequests, 30_000, `${expectedRequests} model requests`);
  await host.waitFor(() => ["completedSuccess", "completedInterrupted", "error"].includes(String(host.control(sessionId)?.phase)), 30_000, "the turn to finish");
  await new Promise((done) => setTimeout(done, 400));
  return sessionId;
}

const notices = (host: FakeHost, sessionId: string) =>
  host
    .rows(sessionId)
    .filter((row) => row.kind === "timelineMarker" && (row.marker as { type?: string; kind?: string }).type === "reviewLoop" && (row.marker as { kind?: string }).kind === "loop")
    .map((row) => String((row.marker as { summary?: unknown }).summary));
const toolRows = (host: FakeHost, sessionId: string) => host.rows(sessionId).filter((row) => row.kind === "toolCall");
const permissionRequests = (host: FakeHost) =>
  host.frames.filter((wire) => JSON.stringify(wire).includes("\"permission\"") && JSON.stringify(wire).includes("pendingInteractions"));

test("entropy stop: a Read proposed before the loop is discarded and never admitted, then the retry's answer is kept", { timeout: 90_000 }, async () => {
  await withMonitor("stop", async (host) => {
    script.push(
      { proposal: { id: "call_discarded", path: PROPOSED }, parts: LOOP, entropy: 0.02, logprob: SURE },
      { parts: ["A short, direct answer."], logprob: SURE },
    );
    const before = requests.length;
    const sessionId = await runTurn(host, "Create the file and explain", 2);
    if (process.env.ROW1196_DEBUG) console.log("ROWS", JSON.stringify(host.rows(sessionId).map((row) => [row.kind, row.state, row.toolName ?? row.name])), JSON.stringify(requests[before + 1]?.messages.map((m) => m.role)));
    assert.equal(requests.length - before, 2, "exactly one repeat");
    assert.equal(requests[before]?.logprobs, true);
    assert.equal(toolRows(host, sessionId).length, 0, `no tool row was admitted: ${JSON.stringify(toolRows(host, sessionId))}`);
    assert.equal(permissionRequests(host).length, 0, "no permission request was raised for the discarded proposal");
    const second = requestText(requests[before + 1]!);
    assert.match(second, /Loop monitor: your previous output was stopped because it kept repeating itself\./u);
    assert.doesNotMatch(second, /call_discarded|marker-text-only-a-read-returns|the same line again/u, "neither the proposal nor the looping text is sent back");
    const found = notices(host, sessionId);
    assert.equal(found.length, 1, JSON.stringify(found));
    assert.match(found[0]!, /^Stopped a loop in fixture-model: the text repeats and normalized token entropy is 0\.02 \(below 0\.20\) over the last \d+ entropy-scored tokens\. Asking again once\.$/u);
    const texts = host.rows(sessionId).filter((row) => row.kind === "assistantText").map((row) => String(row.text));
    assert.ok(texts.includes("A short, direct answer."), JSON.stringify(texts));
    assert.ok(!texts.some((text) => text.includes("the same line again.")), JSON.stringify(texts));
    // The retraction is part of the projection's snapshot, not only of the live delta fold: a
    // fresh subscription must not resurrect the discarded proposal as an error row.
    const resubscribed = await host.call("v4/conversation/subscribe", { topic: `conversation/${sessionId}`, connectionId: `test-resubscribe-${sessionId}`, clientMode: "desktop-continuous" });
    assert.equal(resubscribed.error, undefined, JSON.stringify(resubscribed.error));
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(toolRows(host, sessionId).length, 0, `no tool row after resubscribe: ${JSON.stringify(toolRows(host, sessionId))}`);
    const resubscribedTexts = host.rows(sessionId).filter((row) => row.kind === "assistantText").map((row) => String(row.text));
    assert.ok(resubscribedTexts.includes("A short, direct answer."), JSON.stringify(resubscribedTexts));
  });
});

test("entropy flag: the same stream with the flag action only reports a possible loop", { timeout: 90_000 }, async () => {
  await withMonitor("flag", async (host) => {
    script.push({ proposal: { id: "call_flagged", path: PROPOSED }, parts: LOOP, entropy: 0.02, logprob: SURE }, { parts: ["Written."], logprob: SURE });
    const sessionId = await runTurn(host, "Create the file and explain", 1);
    const found = notices(host, sessionId);
    assert.equal(found.length, 1, JSON.stringify(found));
    assert.match(found[0]!, /^Possible loop in fixture-model: the text repeats and normalized token entropy is 0\.02 \(below 0\.20\)/u);
    assert.doesNotMatch(found[0]!, /Stopped a loop/u, "flag never stops the step");
  });
});

test("low entropy without a repeating text and repeating text with unavailable entropy are not stopped", { timeout: 90_000 }, async () => {
  await withMonitor("stop", async (host) => {
    const varied = Array.from({ length: 24 }, (_, index) => `distinct${index} word${index * 7} `);
    script.push({ parts: varied, entropy: 0.01, logprob: SURE });
    const before = requests.length;
    const sessionId = await runTurn(host, "Explain", 1);
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(requests.length - before, 1);
    assert.deepEqual(notices(host, sessionId), []);
  });
  await withMonitor("stop", async (host) => {
    script.push({ parts: LOOP, logprob: SURE });
    const before = requests.length;
    const sessionId = await runTurn(host, "Explain", 1);
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(requests.length - before, 1, "no entropy, confident tokens: the monitor does nothing");
    assert.deepEqual(notices(host, sessionId), []);
  });
});
