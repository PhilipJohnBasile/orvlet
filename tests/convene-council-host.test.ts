import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { HYBRID_MODEL_ID } from "../packages/shared/src/hybrid-routing.ts";
import { COUNCIL_PRESETS } from "../packages/shared/src/model-comparisons.ts";
import { CONVENE_COUNCIL_HOST_TIMEOUT_MS, orvletConveneCouncilRequestParamsSchema } from "../packages/shared/src/orvlet-protocol/convene-council.ts";
import { createConveneCouncilHost } from "../packages/services/src/model-comparisons/conveneCouncilHost.ts";
import { createModelComparisonService, type ModelComparisonTextGenerator } from "../packages/services/src/model-comparisons/modelComparisonService.ts";

const workspace = { workspacePath: "/project", workspaceIdentity: "local-project", workspaceKey: "local-project" };
const request = orvletConveneCouncilRequestParamsSchema.parse({
  requestId: "request-1", sessionId: "chat-1", prompt: "Assess this decision", workspace,
});
const providers = [
  { providerId: "first", config: {}, models: [
    { modelId: "alpha", config: {} }, { modelId: "disabled", config: { enabled: false } },
    { modelId: HYBRID_MODEL_ID, config: {} }, { modelId: "beta", config: {} },
  ] },
  { providerId: "external-agent", config: {}, models: [{ modelId: "external", config: {} }] },
  { providerId: "hidden", config: { visibility: "hidden" as const }, models: [{ modelId: "ignored", config: {} }] },
  { providerId: "second", config: {}, models: [{ modelId: "gamma", config: {} }] },
];

async function fixture(t: TestContext, generateText: ModelComparisonTextGenerator["generateText"]) {
  const dir = await mkdtemp(join(tmpdir(), "convene-council-"));
  const service = createModelComparisonService({ dir, decisionLedgerDir: join(dir, "ledger"), generateText, shuffleDelegates: (order) => order });
  t.after(async () => {
    service.disposeAll();
    await rm(dir, { recursive: true, force: true });
  });
  return { service, dir };
}

test("automatic selection prefers provider diversity and saves parallel delegates and the chair verdict", { timeout: 5_000 }, async (t) => {
  const delegates: string[] = [];
  let releaseDelegates!: () => void;
  const entered = new Promise<void>((resolve) => { releaseDelegates = resolve; });
  const { service, dir } = await fixture(t, async ({ messages, selection }) => {
    if (messages[0]?.content.includes("Give an independent assessment")) {
      delegates.push(`${selection.providerId}/${selection.modelId}`);
      if (delegates.length === 3) releaseDelegates();
      await entered;
      return { text: `Independent answer from ${selection.modelId}` };
    }
    assert.equal(delegates.length, 3);
    assert.equal(selection.modelId, "alpha");
    const scores = [1, 2, 3].map((delegate) => ({ delegate, score: 9, rationale: "Supported." }));
    return { text: JSON.stringify({
      consensus: "Run the pilot.",
      recommendation: "Measure the pilot.",
      disagreements: [],
      scores,
      rubricScores: scores.flatMap((score) => COUNCIL_PRESETS.decision.rubric.map(
        ({ id }) => ({ ...score, criterionId: id }),
      )),
    }) };
  });
  const run = createConveneCouncilHost({ service, getProviders: () => providers });
  const result = await run({ ...request, targetBar: 8, signal: new AbortController().signal });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) throw new Error(result.message);
  assert.deepEqual(result.delegateModels, ["first/alpha", "second/gamma", "first/beta"]);
  assert.deepEqual(delegates, result.delegateModels);
  assert.equal(result.chairModel, "first/alpha");
  assert.equal(result.verdict.recommendation, "Measure the pilot.");
  assert.deepEqual(result.barResult, { target: 8, passed: true });
  await service.whenIdle(result.comparisonId);

  const reader = createModelComparisonService({ dir, generateText: async () => assert.fail("Read should not generate text") });
  t.after(() => reader.disposeAll());
  const saved = await reader.getComparison({ comparisonId: result.comparisonId });
  assert.deepEqual(saved?.origin, { sessionId: "chat-1", workspaceKey: "local-project" });
  assert.equal(saved?.turns[0]?.id, result.turnId);
  assert.equal(saved?.turns[0]?.answers.filter(({ status }) => status === "done").length, 3);
  assert.equal(saved?.turns[0]?.council?.recommendation, result.verdict.recommendation);
  assert.equal((await reader.listComparisons())[0]?.councilPreset, "decision");
});

test("refuses remote bindings, insufficient models and invalid seats before creating history", async (t) => {
  const { service } = await fixture(t, async () => assert.fail("Refused calls should not generate text"));
  const signal = new AbortController().signal;
  const run = createConveneCouncilHost({ service, getProviders: () => providers });
  const remote = { ...workspace, workspaceIdentity: "remote:ssh:mac:22:tester:/project", workspaceKey: "remote:ssh:mac:22:tester:/project" };
  const remoteResult = await run({ ...request, workspace: remote, signal });
  assert.equal(!remoteResult.ok && remoteResult.code, "remote_unsupported");
  const insufficient = createConveneCouncilHost({ service, getProviders: () => providers.slice(-1) });
  assert.match(JSON.stringify(await insufficient({ ...request, signal })), /insufficient_models.*Enable another model/);
  assert.match(JSON.stringify(await run({ ...request, models: ["first/alpha", "first/alpha"], signal })), /invalid_request/);
  assert.match(JSON.stringify(await run({ ...request, models: ["first/alpha", "first/disabled"], signal })), /invalid_request/);
  assert.deepEqual(await service.listComparisons(), []);
});

test("abort stops the admitted comparison and preserves its stopped turns", { timeout: 5_000 }, async (t) => {
  let start!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const { service } = await fixture(t, async ({ signal }) => {
    signal.throwIfAborted();
    start();
    return await new Promise<never>((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const calls = t.mock.method(service, "stopTurn");
  const controller = new AbortController();
  const run = createConveneCouncilHost({ service, getProviders: () => providers });
  const pending = run({ ...request, models: ["first/alpha", "second/gamma"], signal: controller.signal });
  await started;
  controller.abort();
  assert.deepEqual(await pending, { ok: false, code: "cancelled", message: "The Council was cancelled." });
  const [summary] = await service.listComparisons();
  assert.ok(summary);
  assert.equal(calls.mock.callCount(), 1);
  assert.deepEqual(calls.mock.calls[0]?.arguments, [{ comparisonId: summary.id }]);
  await service.whenIdle(summary.id);
  const saved = await service.getComparison({ comparisonId: summary.id });
  assert.ok(saved?.turns[0]?.answers.every(({ status, error }) => status === "error" && error === "Stopped"));
});

test("the five-minute deadline bounds even delayed creation and prevents late prompt admission", async (t) => {
  const { service } = await fixture(t, async () => assert.fail("A timed-out call should not generate text"));
  const create = service.createComparison.bind(service);
  let resumeCreation!: () => void;
  const delayed = new Promise<void>((resolve) => { resumeCreation = resolve; });
  const creation = t.mock.method(service, "createComparison", async (params) => {
    await delayed;
    return await create(params);
  });
  const send = t.mock.method(service, "sendPrompt");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const run = createConveneCouncilHost({ service, getProviders: () => providers });
  const pending = run({ ...request, signal: new AbortController().signal });
  assert.equal(creation.mock.callCount(), 1);
  t.mock.timers.tick(CONVENE_COUNCIL_HOST_TIMEOUT_MS);
  assert.deepEqual(await pending, { ok: false, code: "failed", message: "The Council exceeded its five-minute limit." });
  resumeCreation();
  await creation.mock.calls[0]?.result;
  assert.equal(send.mock.callCount(), 0);
});

test("ConveneCouncil runs full two-wave 5x5 Cross-Lab Council, auto-advances Wave 2, and records D-01", { timeout: 5_000 }, async (t) => {
  const { service } = await fixture(t, async ({ messages, selection }) => {
    const joined = messages.map((m) => m.content).join("\n");
    if (joined.includes("Distill consensus points")) {
      return {
        text: JSON.stringify({
          consensusPoints: ["Keep local-first persistence."],
          faultLines: [],
          motions: [{
            id: "M1",
            title: "Adopt 5x5 protocol",
            proposal: "Run two-wave ballots.",
            acceptanceGates: ["All tests pass"],
            killSwitches: ["Fail closed on invalid ballot"],
            votingRule: "majority",
          }],
        }),
      };
    }
    if (joined.includes("STRICT RULE: The motion tallies below are final")) {
      return { text: "Ratified action plan: adopt 5x5 protocol." };
    }
    if (joined.includes("Wave 2 — Cross-Examination")) {
      const peerMatch = /Required targetSeatIds: (\[[^\]]+\])/u.exec(joined);
      const peers: string[] = peerMatch ? JSON.parse(peerMatch[1]!) : [];
      return {
        text: JSON.stringify({
          peerCrossExam: peers.map((targetSeatId) => ({
            targetSeatId,
            disposition: "agree",
            claimRef: "local-first persistence",
            response: "Confirmed.",
          })),
          votes: [{ motionId: "M1", vote: "YES", rationale: "Verified." }],
        }),
      };
    }
    return { text: `Wave 1 independent assessment from ${selection.providerId}/${selection.modelId}` };
  });
  const run = createConveneCouncilHost({ service, getProviders: () => providers });
  const crossLabRequest = orvletConveneCouncilRequestParamsSchema.parse({
    requestId: "request-5x5",
    sessionId: "chat-1",
    prompt: "Evaluate 5x5 Cross-Lab Council adoption",
    protocol: "cross-lab-5x5",
    executionMode: "text-only",
    rosterPresetId: "research-ml-5x5",
    workspace,
  });
  const result = await run({ ...crossLabRequest, signal: new AbortController().signal });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) throw new Error(result.message);
  assert.equal(result.protocol, "cross-lab-5x5");
  assert.equal(result.delegateModels.length, 5);
  assert.equal(result.decisionId, "D-01");
  assert.equal(result.motionTallies?.[0]?.outcome, "ratified");
  assert.ok(result.effectiveVotes !== undefined && result.effectiveVotes >= 1);
  await service.whenIdle(result.comparisonId);
});
