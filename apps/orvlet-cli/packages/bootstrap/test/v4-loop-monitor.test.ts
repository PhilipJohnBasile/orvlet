// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-loop-monitor.test.ts
// Loop monitor (specs/loop-monitor.md) end to end: a fake desktop Host drives the real Orvlet
// protocol agent against a scripted OpenAI-compatible model on 127.0.0.1 that streams token
// log-probabilities, in an isolated home. Assertions are about requests the model really received
// and rows the agent really published.
import "../../../../../tests/helpers/scratch-process-home.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { FakeHost, startModel, textOf, type Model, type RecordedRequest } from "./protocol-host-harness.ts";

let model: Model;
let home: AcpHome;

const LOOP = Array.from({ length: 24 }, () => "the same line again. ");
const UNSURE = Math.log(0.2);
const SURE = Math.log(0.95);

before(async () => {
  model = await startModel();
  home = await createAcpHome(model.port);
});

after(async () => {
  await model.close();
  await home.cleanup();
});

async function withMonitor(loopMonitor: Record<string, unknown> | undefined, run: (host: FakeHost) => Promise<void>): Promise<void> {
  await writeFile(
    join(home.home, ".orvlet", "stream-rules.json"),
    JSON.stringify({ version: 1, rules: [], ...(loopMonitor ? { loopMonitor } : {}) }),
  );
  // Settings are read when the task's runtime starts: a fresh agent per case.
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
  const before = model.requests.length;
  const sent = await host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await host.waitFor(() => model.requests.length >= before + expectedRequests, 30_000, `${expectedRequests} model requests`);
  // The turn ran (Stop was offered) and has finished (Stop is no longer offered).
  const ran = () =>
    host.frames.some((wire) => {
      if (wire.topic !== `conversation/${sessionId}`) return false;
      const deltas = ((wire as { frame?: { payload?: { deltas?: unknown[] } } }).frame?.payload?.deltas ?? []) as Array<{ op?: string; patch?: { control?: { canStop?: boolean } } }>;
      return deltas.some((delta) => delta.op === "state.updated" && delta.patch?.control?.canStop === true);
    });
  await host.waitFor(() => ran() && host.control(sessionId)?.canStop === false, 30_000, "the turn to finish");
  await new Promise((done) => setTimeout(done, 200));
  return sessionId;
}

function loopNotices(host: FakeHost, sessionId: string): Array<Record<string, unknown>> {
  return host
    .rows(sessionId)
    .filter((row) => row.kind === "timelineMarker" && (row.marker as { type?: string; kind?: string }).type === "reviewLoop" && (row.marker as { kind?: string }).kind === "loop")
    .map((row) => row.marker as Record<string, unknown>);
}

const requestText = (request: RecordedRequest) => request.messages.map((message) => textOf(message.content)).join("\n");

test("off by default: no logprobs are asked and nothing is reported", { timeout: 60_000 }, async () => {
  await withMonitor(undefined, async (host) => {
    model.script.push({ kind: "deltas", parts: LOOP, logprob: UNSURE });
    const before = model.requests.length;
    const sessionId = await runTurn(host, "Explain", 1);
    assert.equal(model.requests[before]?.logprobs, undefined, "no logprobs field without the monitor");
    assert.equal(loopNotices(host, sessionId).length, 0);
  });
});

test("flag: a repeating, unsure stream keeps its answer and gets one loop notice", { timeout: 60_000 }, async () => {
  await withMonitor({ enabled: true, action: "flag", threshold: 0.5 }, async (host) => {
    model.script.push({ kind: "deltas", parts: LOOP, logprob: UNSURE });
    const before = model.requests.length;
    const sessionId = await runTurn(host, "Explain", 1);
    assert.equal(model.requests.length - before, 1, "no retry when flagging");
    assert.equal(model.requests[before]?.logprobs, true, "the agent step asks for logprobs");
    const notices = loopNotices(host, sessionId);
    assert.equal(notices.length, 1, JSON.stringify(notices));
    assert.equal(notices[0]!.outcome, "concern");
    assert.match(String(notices[0]!.summary), /^Possible loop in fixture-model: the text repeats and token confidence is 0\.20 \(below 0\.50\)/u);
    // Flagging changes nothing else: no discarded step, no reminder in a later request.
    assert.equal(host.rows(sessionId).filter((row) => row.kind === "timelineMarker" && (row.marker as { type?: string }).type === "streamRuleFired").length, 0);
  });
});

test("a repeating stream with sure tokens is not a loop for the monitor", { timeout: 60_000 }, async () => {
  await withMonitor({ enabled: true, action: "stop", threshold: 0.5 }, async (host) => {
    model.script.push({ kind: "deltas", parts: LOOP, logprob: SURE });
    const before = model.requests.length;
    const sessionId = await runTurn(host, "Explain", 1);
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(model.requests.length - before, 1);
    assert.equal(loopNotices(host, sessionId).length, 0);
  });
});

test("stop: the looping step is discarded, the reminder is sent, and the second answer is kept", { timeout: 60_000 }, async () => {
  await withMonitor({ enabled: true, action: "stop", threshold: 0.5 }, async (host) => {
    model.script.push(
      { kind: "deltas", parts: [...LOOP, ...LOOP], logprob: UNSURE },
      { kind: "deltas", parts: ["A short, direct answer."], logprob: SURE },
    );
    const before = model.requests.length;
    const sessionId = await runTurn(host, "Explain", 2);
    const [first, second] = model.requests.slice(before);
    assert.equal(model.requests.length - before, 2, "exactly one repeat");
    assert.doesNotMatch(requestText(first!), /Loop monitor:/u);
    assert.match(requestText(second!), /Loop monitor: your previous output was stopped because it kept repeating itself\./u);
    assert.doesNotMatch(requestText(second!), /the same line again/u, "the discarded output is not sent back");
    const notices = loopNotices(host, sessionId);
    assert.equal(notices.length, 1);
    assert.match(String(notices[0]!.summary), /^Stopped a loop in fixture-model: .* Asking again once\.$/u);
    const texts = host.rows(sessionId).filter((row) => row.kind === "assistantText").map((row) => String(row.text));
    assert.ok(texts.includes("A short, direct answer."), JSON.stringify(texts));
    assert.ok(!texts.some((text) => text.includes("the same line again.")), JSON.stringify(texts));
  });
});

test("stop happens at most once per turn; a second loop is flagged", { timeout: 60_000 }, async () => {
  await withMonitor({ enabled: true, action: "stop", threshold: 0.5 }, async (host) => {
    model.script.push({ kind: "deltas", parts: LOOP, logprob: UNSURE }, { kind: "deltas", parts: LOOP, logprob: UNSURE });
    const before = model.requests.length;
    const sessionId = await runTurn(host, "Explain", 2);
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(model.requests.length - before, 2);
    const summaries = loopNotices(host, sessionId).map((notice) => String(notice.summary));
    assert.equal(summaries.length, 2, JSON.stringify(summaries));
    assert.match(summaries[0]!, /^Stopped a loop/u);
    assert.match(summaries[1]!, /^Possible loop/u);
  });
});
