// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-request-timing.test.ts
// Request timing (specs/request-timing.md) through the real protocol agent and a scripted
// OpenAI-compatible model on 127.0.0.1 that streams its answer one character per delta at set
// delays: session/debug rounds carry the turn, the first-content time and the delta cadence.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { SESSION_DEBUG_LIMITS } from "@orvlet/shared";
import { startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
const script: ModelStep[] = [];

before(async () => {
  harness = await startProtocolAgent(() => script.shift() ?? { text: "Done." });
});

after(async () => {
  await harness.close();
});

interface Round {
  requestId: string;
  turnId?: string;
  tokensPerSecond: number | null;
  timing?: {
    admissionWaitMs?: number;
    firstEventMs?: number;
    firstContentMs?: number;
    durationMs?: number;
    cadence?: { deltaCount: number; firstDeltaMs: number; intervalsMs?: number[]; p95Ms: number; maxMs: number; stddevMs: number };
  };
}

test("a streamed turn's round reports queue, first content and the gaps between deltas", { timeout: 60_000 }, async () => {
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);

  // "Hello" arrives after 60 ms, then 20, 20, 150 (a spike), 20 ms apart.
  script.push({ text: "Hello", streamDelaysMs: [60, 20, 20, 150, 20] });
  const sent = await harness.host.command("sendText", sessionId, { text: "Say hello" });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, "Hello");

  let rounds: Round[] = [];
  for (let attempt = 0; attempt < 50 && rounds.length === 0; attempt += 1) {
    const response = await harness.host.call("session/debug", { sessionId });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    rounds = (response.result as { rounds: Round[] }).rounds;
    if (rounds.length === 0) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(rounds.length, 1, JSON.stringify(rounds));
  const round = rounds[0]!;
  assert.ok(round.turnId, "the round names its turn");
  const timing = round.timing!;
  assert.ok(timing, JSON.stringify(round));
  assert.equal(timing.admissionWaitMs !== undefined, true);
  const cadence = timing.cadence!;
  // The first delta left the server after 60 ms. The local think-tag parser holds short answers,
  // so the visible first content is later; the raw first delta is what the provider did.
  assert.ok(cadence.firstDeltaMs >= 50, `first delta ${cadence.firstDeltaMs}`);
  assert.ok((timing.firstContentMs ?? 0) >= cadence.firstDeltaMs, JSON.stringify(timing));
  assert.ok((timing.durationMs ?? 0) >= cadence.firstDeltaMs + 150, JSON.stringify(timing));
  assert.equal(cadence.deltaCount, 5);
  assert.equal(cadence.intervalsMs?.length, 4);
  const spike = Math.max(...cadence.intervalsMs!);
  assert.ok(spike >= 130, `spike ${spike}`);
  assert.equal(cadence.maxMs, spike);
  assert.ok(cadence.stddevMs > 0);
  assert.equal(SESSION_DEBUG_LIMITS.cadenceRounds, 20);
  // The rate starts at the first delta: 5 output tokens over the ~210 ms of streaming, not over the
  // few milliseconds after the held answer became visible.
  assert.ok(round.tokensPerSecond !== null && round.tokensPerSecond < 100, `rate ${round.tokensPerSecond}`);

  // The model request monitor (specs/status-bar.md) reads this request as sent by its id.
  const byId = await harness.host.call("session/lastModelRequest", { sessionId, requestId: round.requestId });
  assert.equal(byId.error, undefined, JSON.stringify(byId.error));
  const request = (byId.result as { request: { requestId?: string; purpose: string; body: unknown } | null }).request;
  assert.equal(request?.requestId, round.requestId);
  assert.equal(request?.purpose, "agent_step");
  assert.match(JSON.stringify(request?.body), /Say hello/u);
  const unknown = await harness.host.call("session/lastModelRequest", { sessionId, requestId: "no-such-request" });
  assert.equal((unknown.result as { request: unknown }).request, null);
});
