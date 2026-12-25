// Run with: ORVLET_ROW1386_EXPIRY_WAIT_MS=3660000 pnpm exec tsx --test tests/prompt-cache-expiry-built-cli-row1386.test.ts
// Row 1386, no expiry claim from the wire format (specs/prompt-cache-visualizer.md): the built agent
// (`orvlet.cjs app-server --stdio --surface desktop`) talks to a scripted Anthropic Messages
// endpoint on 127.0.0.1 (a keyless custom provider whose API type is `anthropic-messages`) that
// reports `cache_creation_input_tokens` and `cache_read_input_tokens`. After a cache write and a
// reused read, the same agent process stays idle in real time for ORVLET_ROW1386_EXPIRY_WAIT_MS;
// then the unchanged prompt prefix reads nothing from the cache. The endpoint speaks Anthropic's
// format but is not Anthropic's own API host, so however long the idle gap the cause stays
// `other`; `likely_expired` is reserved for the vendor's own endpoint (observer unit tests). No
// clock is faked. Opt-in: skipped unless ORVLET_ROW1386_EXPIRY_WAIT_MS is set to a whole number of
// milliseconds, because the meaningful case takes over an hour.
// ORVLET_ROW1386_EXPIRY_EVIDENCE=<file> keeps a JSON summary.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { agentEnv, CLI, renderCacheMissUi, renderedCauseLabels, runTurn, startAgent } from "./fixtures/row1386-built-agent.ts";

const rawWait = process.env.ORVLET_ROW1386_EXPIRY_WAIT_MS?.trim() ?? "";
// An unset or empty variable must skip: Number("") is 0, which earlier made this test always run.
const waitMs = /^\d+$/u.test(rawWait) ? Number(rawWait) : Number.NaN;
const skip = !existsSync(CLI) ? "needs the built CLI (node scripts/build-desktop-agent-cli.mjs)"
  : !Number.isSafeInteger(waitMs) ? "set ORVLET_ROW1386_EXPIRY_WAIT_MS (3660000 for the over-one-hour case)" : false;

interface CacheStep { inputTokens: number; cacheWrite: number; cacheRead: number; text: string }
interface TurnRequest { at: number; model: string; systemDigest: string; toolsDigest: string; authorizationPresent: boolean }
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex").slice(0, 16);

async function startAnthropicModel() {
  const script: CacheStep[] = [];
  const requests: TurnRequest[] = [];
  const paths = new Set<string>();
  const server: Server = createServer((request, response) => {
    void handle(request, response).catch(() => response.destroy());
  });
  async function handle(request: IncomingMessage, response: ServerResponse) {
    assert.equal(request.socket.remoteAddress, "127.0.0.1");
    paths.add(`${request.method} ${request.url}`);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (request.method !== "POST" || !String(request.url).endsWith("/messages")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fixture-claude", type: "model", display_name: "Fixture" }], has_more: false }));
      return;
    }
    const lastText = JSON.stringify(body.messages?.at(-1)?.content ?? "");
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const isTurn = Boolean(body.stream) && tools.length > 0 && !lastText.includes("memory extraction subagent");
    const step = isTurn ? script.shift() : { inputTokens: 1, cacheWrite: 0, cacheRead: 0, text: body.stream ? "Nothing to save." : "Fixture title" };
    assert.ok(step, "every agent turn request has a scripted cache step");
    if (isTurn) requests.push({ at: Date.now(), model: String(body.model), systemDigest: digest(body.system),
      toolsDigest: digest(body.tools), authorizationPresent: Boolean(request.headers["x-api-key"] || request.headers.authorization) });
    const usage = { input_tokens: step.inputTokens - step.cacheWrite - step.cacheRead,
      cache_creation_input_tokens: step.cacheWrite, cache_read_input_tokens: step.cacheRead, output_tokens: 1 };
    const message = { id: `msg_row1386_${requests.length}`, type: "message", role: "assistant", model: body.model,
      content: [], stop_reason: null, stop_sequence: null, usage };
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...message, content: [{ type: "text", text: step.text }], stop_reason: "end_turn",
        usage: { ...usage, output_tokens: 3 } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const event = (type: string, data: Record<string, unknown>) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event("message_start", { message });
    event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    event("content_block_delta", { index: 0, delta: { type: "text_delta", text: step.text } });
    event("content_block_stop", { index: 0 });
    event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } });
    event("message_stop", {});
    response.end();
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return { port: address.port, script, requests, paths, close: async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  } };
}

test("a non-vendor Anthropic-format endpoint never gets an expiry claim after a real idle gap", { skip, timeout: (Number.isSafeInteger(waitMs) ? waitMs : 0) + 300_000 }, async (t) => {
  const model = await startAnthropicModel();
  t.after(() => model.close());
  const home = await createAcpHome(model.port, undefined, { extraModelIds: [] });
  t.after(() => home.cleanup());
  // Keyless custom provider whose wire API is Anthropic Messages (the runtime's `anthropic` kind).
  const providerPath = home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!;
  const provider = JSON.parse(await readFile(providerPath, "utf8"));
  const rule = provider.config.providerConfigRules.providerRules[0];
  rule.config.api = { type: "anthropic-messages", baseUrl: `http://127.0.0.1:${model.port}/v1` };
  rule.config.personalModelIds = ["fixture-claude"];
  provider.config.defaultModelSelection = { providerId: "fixture", modelId: "fixture-claude" };
  await writeFile(providerPath, JSON.stringify(provider));
  const env = agentEnv(home);
  const evidence: Record<string, unknown> = { cli: CLI, cliSHA256: createHash("sha256").update(await readFile(CLI)).digest("hex"), waitMs };

  const agent = startAgent(env, home.workspace);
  t.after(async () => { await agent.close().catch(() => undefined); });
  const created = await agent.host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "default" } });
  const sessionId = (created.result as { sessionId: string }).sessionId;
  await agent.host.subscribe(sessionId);
  const turn = async (text: string, step: CacheStep) => {
    model.script.push(step);
    await runTurn(agent, sessionId, text, step.text, () => model.requests.length);
  };

  await turn("ROW1386 expiry first", { inputTokens: 3_000, cacheWrite: 2_900, cacheRead: 0, text: "Cached prefix written." });
  await turn("ROW1386 expiry second", { inputTokens: 3_100, cacheWrite: 100, cacheRead: 2_900, text: "Cached prefix read." });
  const idleStarted = Date.now();
  await delay(waitMs);
  await turn("ROW1386 expiry third", { inputTokens: 3_200, cacheWrite: 3_100, cacheRead: 0, text: "Nothing read after idling." });
  const idleObservedMs = model.requests[2]!.at - model.requests[1]!.at;
  evidence.idle = { requestedWaitMs: waitMs, observedRequestGapMs: idleObservedMs, idleStarted };

  assert.equal(model.requests.length, 3);
  assert.ok(model.requests.every((request) => request.model === "fixture-claude"));
  assert.ok(model.requests.every((request) => !request.authorizationPresent), "the keyless endpoint received no fabricated credential");
  assert.equal(model.requests[2]!.systemDigest, model.requests[1]!.systemDigest, "unchanged system prompt");
  assert.equal(model.requests[2]!.toolsDigest, model.requests[1]!.toolsDigest, "unchanged tools");
  assert.ok(idleObservedMs >= waitMs, "the agent really stayed idle for the requested time");
  const expected = "other";

  const debug = await agent.debug(sessionId);
  const rounds = debug.rounds.filter((round) => (round.usage.inputTokens ?? 0) >= 3_000);
  assert.equal(rounds.length, 3, JSON.stringify(debug.rounds));
  assert.deepEqual(rounds.map((round) => round.usage.cachedWriteInputTokens), [2_900, 100, 3_100]);
  assert.deepEqual(rounds.map((round) => round.usage.cachedInputTokens), [0, 2_900, 0]);
  assert.deepEqual(rounds.map((round) => round.cacheMissCause ?? null), [null, null, expected]);
  const usage = await agent.usage(sessionId);
  assert.deepEqual(usage.cacheMisses?.map((miss) => [miss.requestId, miss.cause]), [[rounds[2]!.requestId, expected]]);
  const rendered = await renderCacheMissUi(join(home.home, "row1386-expiry-capture.json"), { usage, debug }, home.home);
  const label = "other or unknown prefix change";
  evidence.renderedLabels = { cost: renderedCauseLabels(rendered.cost), timeline: renderedCauseLabels(rendered.timeline) };
  assert.ok(rendered.cost.includes(rounds[2]!.requestId));
  evidence.expected = expected;
  evidence.rounds = rounds.map((round) => ({ requestId: round.requestId, inputTokens: round.usage.inputTokens,
    cachedInputTokens: round.usage.cachedInputTokens, cachedWriteInputTokens: round.usage.cachedWriteInputTokens,
    cacheMissCause: round.cacheMissCause ?? null }));
  evidence.cacheMisses = usage.cacheMisses;
  evidence.providerPaths = [...model.paths];
  evidence.exit = await agent.close();
  const target = process.env.ORVLET_ROW1386_EXPIRY_EVIDENCE;
  if (target) {
    await mkdir(resolve(target, ".."), { recursive: true });
    await writeFile(target, `${JSON.stringify(evidence, null, 2)}\n`);
  }
  assert.deepEqual(evidence.renderedLabels, { cost: [label], timeline: [label] });
});
