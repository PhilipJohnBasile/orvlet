// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/prompt-cache-double-row1646.test.ts
// (loads the built @orvlet/core and @orvlet/adapters: build them first after changes).
// specs/prompt-cache-idle.md and specs/provider-cache-controls.md "Test-only cache surface doubles"
// (ledger row 1646), through the real protocol agent in an isolated home and loopback doubles:
// - an Anthropic Messages double declared by ORVLET_TEST_PROMPT_CACHE_SURFACES gets the anthropic
//   surface (marked as a test double, 5-minute lifetime from Orvlet's default marks, the double's own
//   cache counts) and `session/estimateResume` answers `cached`; after a /compact the estimate is
//   `unknown`, because the compacted context has never been sent;
// - an engine double reporting llama.cpp timings answers `local` with `prefillSeconds`;
// - the same Anthropic double without the variable is an unknown endpoint.
import assert from "node:assert/strict";
import test from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { FakeHost } from "./v4-host-harness.ts";
import { startPromptCacheDouble, type PromptCacheDouble } from "./prompt-cache-double.ts";

const VAR = "ORVLET_TEST_PROMPT_CACHE_SURFACES";
const FIVE_MINUTES = 5 * 60_000;

interface Agent {
  home: AcpHome;
  host: FakeHost;
  double: PromptCacheDouble;
  close(): Promise<void>;
}

async function startAgent(kind: "anthropic" | "engine", declare: boolean): Promise<Agent> {
  const double = await startPromptCacheDouble({
    kind,
    model: "fixture-model",
    prefillTokensPerSecond: 2_000,
    turn: (_body, index) => ({ text: `Answer ${index + 1}.` }),
  });
  const home = await createAcpHome(double.port, undefined, {
    ...(kind === "anthropic" ? { apiExtra: { type: "anthropic-messages" } } : {}),
    modelProperties: { promptProfile: "full", contextWindow: 400_000 },
  });
  // The agent reads the process environment (createAcpHome made HOME the isolated home).
  if (declare) process.env[VAR] = `${kind === "anthropic" ? "anthropic" : "orvlet-engine"}@${double.origin}`;
  else delete process.env[VAR];
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: { ...home.env, ...(declare ? { [VAR]: process.env[VAR] } : {}) }, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
  return {
    home,
    host,
    double,
    close: async () => {
      host.input.end();
      await agent.catch(() => undefined);
      delete process.env[VAR];
      await double.close();
      await home.cleanup();
    },
  };
}

async function newTaskWithTwoTurns(agent: Agent): Promise<string> {
  const ack = await agent.host.command("createSession", null, { workspaceId: agent.home.workspace, config: { mode: "build" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await agent.host.subscribe(sessionId);
  await agent.host.command("sendText", sessionId, { text: "Say hello." });
  await agent.host.waitForAnswer(sessionId, "Answer 1.", 30_000);
  await agent.host.command("sendText", sessionId, { text: "Say hello again." });
  await agent.host.waitForAnswer(sessionId, "Answer 2.", 30_000);
  return sessionId;
}

async function estimate(agent: Agent, sessionId: string) {
  const response = await agent.host.call("session/estimateResume", { sessionId, inputPerMillionUsd: 3 });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return (response.result as { estimate: Record<string, number | string | undefined> }).estimate;
}

test("an Anthropic double declared for the isolated run is cached for 5 minutes, and a compaction forgets it", { timeout: 120_000 }, async () => {
  const agent = await startAgent("anthropic", true);
  try {
    const before = Date.now();
    const sessionId = await newTaskWithTwoTurns(agent);
    const last = await agent.host.call("session/lastModelRequest", { sessionId });
    const controls = (last.result as { request: { cacheControls?: Record<string, unknown> } | null }).request?.cacheControls;
    assert.equal(controls?.surface, "anthropic", JSON.stringify(controls));
    assert.equal(controls?.testDouble, true, "the report says it is a test double");
    assert.equal((controls?.breakpoints as { state: string } | undefined)?.state, "sent");
    const turns = agent.double.requests.filter((request) => request.turn);
    assert.equal(turns.length, 2);
    assert.ok((turns[0]!.marks ?? 0) > 0, "Orvlet sent cache_control marks");
    assert.deepEqual(turns[0]!.ttls, ["default"], "the default (5-minute) marks; retention writes ttl only for api.anthropic.com");
    assert.ok((turns[1]!.cacheReadTokens ?? 0) > 0, "the double reported a cache read for the second turn");

    const cached = await estimate(agent, sessionId);
    assert.equal(cached.kind, "cached", JSON.stringify(cached));
    const expiresAt = Number(cached.expiresAt);
    assert.ok(expiresAt >= before + FIVE_MINUTES && expiresAt <= Date.now() + FIVE_MINUTES, `5-minute lifetime: ${JSON.stringify(cached)}`);
    assert.equal(cached.contextTokens, turns[1]!.promptTokens, "the size is the double's reported input (cached part included)");

    // A typed /compact replaces the context: no cache protects the compacted prompt yet.
    await agent.host.command("compact", sessionId, {});
    await agent.host.waitFor(
      () => agent.host.rows(sessionId).some((row) => row.kind === "timelineMarker" && (row.marker as { type?: string; status?: string } | undefined)?.status === "success"),
      60_000,
      "the compaction row",
    );
    assert.equal(agent.double.requests.filter((request) => request.compaction).length, 1, "the compaction asked the double for one summary");
    const afterCompaction = await estimate(agent, sessionId);
    assert.equal(afterCompaction.kind, "unknown", JSON.stringify(afterCompaction));
  } finally {
    await agent.close();
  }
});

test("an engine double with server timings answers local with the prefill time", { timeout: 120_000 }, async () => {
  const agent = await startAgent("engine", true);
  try {
    const sessionId = await newTaskWithTwoTurns(agent);
    const last = await agent.host.call("session/lastModelRequest", { sessionId });
    const controls = (last.result as { request: { cacheControls?: Record<string, unknown> } | null }).request?.cacheControls;
    assert.equal(controls?.surface, "orvlet-engine", JSON.stringify(controls));
    assert.equal(controls?.testDouble, true);
    const local = await estimate(agent, sessionId);
    assert.equal(local.kind, "local", JSON.stringify(local));
    const tokens = Number(local.contextTokens);
    assert.ok(tokens > 256, JSON.stringify(local));
    // The double declared 2,000 prompt tokens a second.
    assert.equal(local.prefillSeconds, Math.round((tokens / 2_000) * 10) / 10, JSON.stringify(local));
  } finally {
    await agent.close();
  }
});

test("without the test variable the same Anthropic double is an unknown endpoint", { timeout: 120_000 }, async () => {
  const agent = await startAgent("anthropic", false);
  try {
    const sessionId = await newTaskWithTwoTurns(agent);
    const last = await agent.host.call("session/lastModelRequest", { sessionId });
    const controls = (last.result as { request: { cacheControls?: Record<string, unknown> } | null }).request?.cacheControls;
    assert.equal(controls?.surface, "other", JSON.stringify(controls));
    assert.equal(controls?.testDouble, undefined);
    assert.equal((controls?.breakpoints as { state: string } | undefined)?.state, "sent_unverified");
    const unknown = await estimate(agent, sessionId);
    assert.equal(unknown.kind, "unknown", JSON.stringify(unknown));
  } finally {
    await agent.close();
  }
});
