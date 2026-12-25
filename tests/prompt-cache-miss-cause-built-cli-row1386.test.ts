// Run with: pnpm exec tsx --test tests/prompt-cache-miss-cause-built-cli-row1386.test.ts (needs the built CLI)
// Row 1386 (specs/prompt-cache-visualizer.md, "Cache miss attribution"): the real built agent
// (`orvlet app-server --stdio --surface desktop`, the desktop Local Host's process) runs turns
// against a scripted OpenAI-compatible model on 127.0.0.1 that reports prompt-cache usage
// (`prompt_tokens_details.cached_tokens`). A Host-side client sends real v4 commands (prompt,
// collaboration mode, model switch) and reads `session/debug` (the Developer tools timeline) and
// `v4/conversation/usage` (`/cost`). The likely cause of each miss is attributed from what the
// agent actually submitted, persisted in SQLite and read back by a new agent process; the actual
// UI sections render the same causes. Scripted cache counts do not prove a live provider's cache.
// ORVLET_ROW1386_EVIDENCE=<file> keeps a JSON summary.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { agentEnv, CLI, renderCacheMissUi, renderedCauseLabels, runTurn, startAgent, startCacheModel, type CacheStep } from "./fixtures/row1386-built-agent.ts";

const skip = existsSync(CLI) ? false : "needs the built CLI (node scripts/build-desktop-agent-cli.mjs)";

test("built agent attributes, persists and shows the likely cause of each prompt-cache miss", { skip, timeout: 300_000 }, async (t) => {
  const model = await startCacheModel();
  t.after(() => model.close());
  const home = await createAcpHome(model.port, undefined, { extraModelIds: ["fixture-model-b"] });
  t.after(() => home.cleanup());
  const env = agentEnv(home);
  const evidence: Record<string, unknown> = { cli: CLI, cliSHA256: createHash("sha256").update(await readFile(CLI)).digest("hex") };

  let agent = startAgent(env, home.workspace);
  t.after(async () => { await agent.close().catch(() => undefined); });
  const created = await agent.host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "default" } });
  const sessionId = (created.result as { sessionId: string }).sessionId;
  await agent.host.subscribe(sessionId);

  const turn = async (text: string, step: CacheStep) => {
    model.script.push(step);
    await runTurn(agent, sessionId, text, step.text, () => model.requests.length);
  };
  const debug = () => agent.debug(sessionId);
  const usage = () => agent.usage(sessionId);

  // 1. First request writes nothing to compare against; 2. the unchanged prefix is reused (no miss).
  await turn("ROW1386 first question", { promptTokens: 2_000, cachedTokens: 0, text: "Answer one." });
  await turn("ROW1386 second question", { promptTokens: 2_100, cachedTokens: 1_900, text: "Answer two." });
  // 3. Plan mode changes the submitted system instructions or tools; the provider reads nothing.
  const planned = await agent.host.command("switchCollaborationMode", sessionId, { mode: "plan" }, agent.host.casBase(sessionId));
  assert.equal(planned.status, "accepted", JSON.stringify(planned));
  await turn("ROW1386 third question", { promptTokens: 2_200, cachedTokens: 0, text: "Answer three." });
  // 4. The user switches the serving model.
  const switched = await agent.host.command("switchModelConfig", sessionId, { provider: "fixture", model: "fixture-model-b", thought: "default" },
    agent.host.casBase(sessionId));
  assert.equal(switched.status, "accepted", JSON.stringify(switched));
  await turn("ROW1386 fourth question", { promptTokens: 2_300, cachedTokens: 0, text: "Answer four." });
  // 5. Same model and prefix, but the provider still read nothing: no evidence for a specific cause.
  await turn("ROW1386 fifth question", { promptTokens: 2_400, cachedTokens: 0, text: "Answer five." });

  const requests = model.requests;
  evidence.turnRequests = requests.map(({ lastUser: _lastUser, ...request }) => request);
  assert.equal(requests.length, 5);
  assert.deepEqual(model.unscripted, [], "no unscripted agent request");
  assert.equal(requests[1]!.systemDigest, requests[0]!.systemDigest);
  assert.equal(requests[1]!.toolsDigest, requests[0]!.toolsDigest);
  assert.ok(requests[2]!.systemDigest !== requests[1]!.systemDigest || requests[2]!.toolsDigest !== requests[1]!.toolsDigest,
    "plan mode actually changed the submitted system instructions or tools");
  assert.equal(requests[3]!.model, "fixture-model-b");
  assert.equal(requests[4]!.model, "fixture-model-b");
  assert.equal(requests[4]!.systemDigest, requests[3]!.systemDigest);
  assert.equal(requests[4]!.toolsDigest, requests[3]!.toolsDigest);

  const liveDebug = await debug();
  const mainRounds = liveDebug.rounds.filter((round) => (round.usage.inputTokens ?? 0) >= 2_000);
  assert.equal(mainRounds.length, 5, JSON.stringify(liveDebug.rounds));
  assert.deepEqual(mainRounds.map((round) => round.cacheMissCause ?? null),
    [null, null, "system_or_tools_changed", "model_changed", "other"]);
  assert.deepEqual(mainRounds.map((round) => round.usage.cachedInputTokens), [0, 1_900, 0, 0, 0]);
  const liveUsage = await usage();
  const causesByRequest = new Map(mainRounds.filter((round) => round.cacheMissCause).map((round) => [round.requestId, round.cacheMissCause]));
  assert.equal(liveUsage.cacheMisses?.length, 3, JSON.stringify(liveUsage));
  assert.deepEqual(liveUsage.cacheMisses!.map((miss) => miss.cause), ["other", "model_changed", "system_or_tools_changed"], "newest first");
  for (const miss of liveUsage.cacheMisses!) {
    assert.equal(causesByRequest.get(miss.requestId), miss.cause, "/cost and the timeline name the same physical request");
    assert.equal(miss.sessionId, sessionId);
    assert.equal(miss.depth, 0);
  }
  assert.equal(liveUsage.cacheMisses![0]!.modelId, "fixture-model-b");
  assert.equal(liveUsage.cacheMisses![2]!.modelId, "fixture-model");
  assert.equal(liveUsage.cacheMissesTruncated, false);
  // Attribution adds no tokens or cost: the per-model totals keep exactly the provider-reported reads.
  const modelReads = Object.fromEntries((liveUsage.models ?? []).map((entry) => [entry.modelId, entry.cacheReadTokens]));
  assert.deepEqual(modelReads, { "fixture-model": 1_900, "fixture-model-b": 0 }, JSON.stringify(liveUsage.models));
  evidence.live = { rounds: mainRounds.map((round) => ({ requestId: round.requestId, inputTokens: round.usage.inputTokens,
    cachedInputTokens: round.usage.cachedInputTokens, cacheMissCause: round.cacheMissCause ?? null })),
    cacheMisses: liveUsage.cacheMisses, models: liveUsage.models };

  // The actual UI sections render the captured responses.
  const rendered = await renderCacheMissUi(join(home.home, "row1386-capture.json"), { usage: liveUsage, debug: liveDebug }, home.home);
  for (const label of ["system instructions or tools changed", "model or provider changed"]) {
    assert.match(rendered.cost, new RegExp(`Likely cause: ${label}`, "u"));
    assert.match(rendered.timeline, new RegExp(`Likely cause: ${label}`, "u"));
  }
  for (const miss of liveUsage.cacheMisses!) assert.ok(rendered.cost.includes(miss.requestId));
  evidence.renderedLabels = { cost: renderedCauseLabels(rendered.cost), timeline: renderedCauseLabels(rendered.timeline) };

  // Restart: a new agent process reads the persisted causes; the in-memory timeline starts empty.
  evidence.firstExit = await agent.close();
  agent = startAgent(env, home.workspace);
  // Opening the task in the restarted Host resumes the stored session (no turn runs).
  const resumed = await agent.host.call("session/resume", { sessionId }, 60_000);
  assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
  const requestsBeforeCold = model.requests.length;
  const coldUsage = await usage();
  assert.deepEqual(coldUsage.cacheMisses, liveUsage.cacheMisses, "SQLite keeps cause, physical request ID and attribution");
  assert.deepEqual(coldUsage.models, liveUsage.models, "token and cost totals are unchanged after restart");
  const coldDebug = await debug();
  assert.equal(coldDebug.rounds.length, 0, "the timeline is in-memory only (200 rounds per task)");
  assert.equal(model.requests.length, requestsBeforeCold, "reading /cost after restart sends nothing to the model");
  evidence.cold = { cacheMisses: coldUsage.cacheMisses, debugRounds: coldDebug.rounds.length };
  evidence.secondExit = await agent.close();

  const target = process.env.ORVLET_ROW1386_EVIDENCE;
  if (target) {
    await mkdir(resolve(target, ".."), { recursive: true });
    await writeFile(target, `${JSON.stringify(evidence, null, 2)}\n`);
  }
});
