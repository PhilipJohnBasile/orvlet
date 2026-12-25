import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  COUNCIL_PRESETS,
  MODEL_COUNCIL_QUERY_SOURCE,
  buildCouncilDelegatePrompt,
  councilSessionConfigSchema,
  evaluateCouncilBar,
  modelComparisonSchema,
  parseCouncilReply,
  type CouncilSessionConfig,
} from "../packages/shared/src/model-comparisons.ts";
import {
  createModelComparisonService,
  type ModelComparisonTextGenerator,
} from "../packages/services/src/model-comparisons/modelComparisonService.ts";

const workspace = { workspacePath: "/local/project", workspaceIdentity: "local-key" };
const config: CouncilSessionConfig = {
  preset: "custom",
  seats: [{ model: "local/alpha", role: "Architecture" }, { model: "cloud/beta" }, { model: "cloud/gamma", nonVoting: true }],
  rubric: [{ id: "correctness", label: "Correctness" }, { id: "risk", label: "Risk" }],
  targetBar: 9.5,
  chairModel: "cloud/beta",
  autoRunChair: true,
};
const models = config.seats.map(({ model }) => model);
const labels = [2, 0, 1];

function verdict(lowVotingScore: number, advertisedBar = true) {
  return {
    consensus: "Prioritize load shedding.",
    disagreements: ["The queue limit depends on the workload."],
    scores: labels.map((_, index) => ({ delegate: index + 1, score: 10, rationale: "Overall" })),
    rubricScores: labels.flatMap((modelIndex, index) => config.rubric.map(({ id }) => ({
      delegate: index + 1, criterionId: id, score: modelIndex === 2 ? 1 : modelIndex === 0 && id === "risk" ? lowVotingScore : 10,
      rationale: "Criteria assessed.",
    }))),
    dissenterHighlights: ["Collect representative traces."],
    barPassed: advertisedBar,
    recommendation: "Measure peak load.",
  };
}

test("presets supply the selected criteria and red-team dissenter default", () => {
  assert.deepEqual(COUNCIL_PRESETS.decision.rubric.map(({ label }) => label), ["Correctness", "Completeness", "Risk awareness", "Clarity"]);
  assert.ok(COUNCIL_PRESETS["code-review"].rubric.some(({ label }) => label === "Security"));
  assert.ok(COUNCIL_PRESETS["design-critique"].rubric.some(({ label }) => label === "Contrast & accessibility"));
  assert.equal(COUNCIL_PRESETS["red-team"].dissenter, true);
  assert.deepEqual(COUNCIL_PRESETS.custom.rubric, []);
  assert.equal(councilSessionConfigSchema.safeParse({ ...config, seats: config.seats.map((seat) => ({ ...seat, nonVoting: true })) }).success, false);
});

test("delegate framing contains its own lens and the rubric only", () => {
  const [system, user] = buildCouncilDelegatePrompt("Assess this candidate.", config.seats[0]!, config.rubric);
  assert.equal(system.role, "system");
  assert.match(system.content, /Specialist lens: Architecture/);
  assert.match(system.content, /Correctness/);
  assert.doesNotMatch(system.content, /alpha|beta|gamma|9\.5|target|round|score/i);
  assert.deepEqual(user, { role: "user", content: "Assess this candidate." });
  const dissenter = buildCouncilDelegatePrompt("Candidate", config.seats[2]!, config.rubric);
  assert.match(dissenter[0].content, /challenge assumptions/);
});

test("the bar uses exact cells independently and ignores the dissenter and the chair's claimed result", () => {
  const low = parseCouncilReply(JSON.stringify(verdict(9.4)), labels, config)!;
  const high = parseCouncilReply(JSON.stringify(verdict(9.5, false)), labels, config)!;
  assert.equal(low.rubricScores?.find(({ modelIndex, criterionId }) => modelIndex === 0 && criterionId === "risk")?.score, 9.4);
  assert.deepEqual(high.dissenterHighlights, ["Collect representative traces."]);
  assert.equal(evaluateCouncilBar(low, config), false);
  assert.equal(evaluateCouncilBar(high, config), true);
  assert.equal(evaluateCouncilBar(high, { ...config, targetBar: undefined }), undefined);
  assert.equal(evaluateCouncilBar({ rubricScores: [] }, config), false, "overall scores cannot substitute");
  assert.equal(evaluateCouncilBar(high, config, [{ modelIndex: 0, status: "done" }, { modelIndex: 1, status: "error" }]), false);
});

test("the rubric parser rejects missing, duplicate, unknown and malformed cells", () => {
  const accepted = verdict(10);
  const [first, second, ...tail] = accepted.rubricScores;
  assert.ok(first && second);
  const invalid = [
    undefined,
    [first, ...tail],
    [first, first, ...tail],
    [first, { ...second, criterionId: "imaginary" }, ...tail],
    [first, { ...second, delegate: 4 }, ...tail],
    [first, { ...second, score: 0.5 }, ...tail],
    [first, { ...second, rationale: "x".repeat(501) }, ...tail],
  ];
  for (const rubricScores of invalid) {
    assert.equal(parseCouncilReply(JSON.stringify({ ...accepted, rubricScores }), labels, config), null);
  }
  assert.ok(parseCouncilReply(JSON.stringify({ ...accepted, rubricScores: undefined }), labels));
});

async function withService(
  generateText: ModelComparisonTextGenerator["generateText"],
  run: (service: ReturnType<typeof createModelComparisonService>, dir: string) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-council-"));
  const service = createModelComparisonService({
    dir,
    generateText,
    shuffleDelegates: () => labels,
    isLocalModel: () => true,
    isConfiguredCouncilModel: (model) => models.includes(model),
  });
  try {
    await run(service, dir);
  } finally {
    service.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
}

test("configured rounds run concurrently, persist their rubric and send fresh blind inputs", async () => {
  const calls: Parameters<ModelComparisonTextGenerator["generateText"]>[0][] = [];
  let chairCount = 0;
  const delegates = Promise.withResolvers<void>();
  const allStarted = Promise.withResolvers<void>();
  await withService(async (call) => {
    calls.push(call);
    if (call.querySource === MODEL_COUNCIL_QUERY_SOURCE) {
      chairCount += 1;
      return { text: JSON.stringify(verdict(chairCount === 1 ? 8.75 : 9.75)) };
    }
    if (calls.length === 3) allStarted.resolve();
    await delegates.promise;
    return { text: `independent response to ${call.messages.at(-1)?.content}` };
  }, async (service, dir) => {
    const session = await service.createComparison({ mode: "side-by-side", models, config });
    assert.equal((await service.listComparisons())[0]?.councilPreset, "custom");
    assert.equal((await service.sendPrompt({ ...workspace, comparisonId: session.id, prompt: "First candidate." })).running, true);
    try {
      await Promise.race([
        allStarted.promise,
        new Promise<never>((_, reject) => {
          AbortSignal.timeout(1500).addEventListener("abort", () => reject(new Error("All three delegates did not start concurrently.")), { once: true });
        }),
      ]);
    } finally {
      delegates.resolve();
    }
    await service.whenIdle(session.id);
    const changedConfig = { ...config, targetBar: 9.75 };
    await service.sendPrompt({ ...workspace, config: changedConfig, comparisonId: session.id, prompt: "Revised candidate." });
    await service.whenIdle(session.id);

    const [first, second] = (await service.getComparison({ comparisonId: session.id }))!.turns;
    assert.equal(first?.council?.barPassed, false);
    assert.equal(second?.council?.barPassed, true);
    assert.equal(first?.councilConfig?.targetBar, 9.5);
    assert.equal(second?.councilConfig?.targetBar, 9.75);
    assert.deepEqual(second?.council?.dissenterHighlights, ["Collect representative traces."]);
    assert.equal(calls.length, 8);
    for (const call of calls.slice(4, 7)) {
      assert.deepEqual(call.messages.map(({ role }) => role), ["system", "user"]);
      assert.equal(call.messages[1]?.content, "Revised candidate.");
      assert.doesNotMatch(JSON.stringify(call.messages), /First candidate|independent response|8\.75|9\.75|round|prior/i);
    }
    const chair = calls.at(-1)?.messages[0]?.content ?? "";
    assert.match(chair, /Delegate 1 \(non-voting dissenter\)/);
    assert.doesNotMatch(chair, /local\/alpha|cloud\/beta|cloud\/gamma|durationMs|inputTokens|First candidate/);
    const saved = modelComparisonSchema.parse(JSON.parse(await readFile(join(dir, `${session.id}.json`), "utf8")));
    assert.equal(saved.version, 1);
    assert.deepEqual(saved.councilWorkspace, workspace);
    assert.equal(saved.turns[1]?.council?.barPassed, true);
    assert.equal((await service.leaderboard()).votes.length, 0);
    await assert.rejects(service.sendPrompt({ ...workspace, workspaceIdentity: "other-key", comparisonId: session.id, prompt: "Wrong identity" }), /original local project/);
    await assert.rejects(service.sendPrompt({ ...workspace, workspaceIdentity: " remote:ssh:foreign ", comparisonId: session.id, prompt: "Remote" }), /local project/);
  });
});

test("Stop settles an in-flight workbench chair and another Host cannot admit a competing round", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  await withService(async ({ querySource, signal }) => {
    if (querySource !== MODEL_COUNCIL_QUERY_SOURCE) return { text: "answer" };
    started.resolve(signal);
    return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ text: JSON.stringify(verdict(10)) }), { once: true }));
  }, async (service, dir) => {
    const session = await service.createComparison({ mode: "side-by-side", models, config });
    const otherHost = createModelComparisonService({ dir, generateText: async () => assert.fail("A competing round must not reach the generator.") });
    await service.sendPrompt({ ...workspace, comparisonId: session.id, prompt: "Candidate" });
    const signal = await started.promise;
    try {
      assert.ok((await service.getComparison({ comparisonId: session.id }))?.councilRunningTurnId);
      await assert.rejects(otherHost.sendPrompt({ ...workspace, comparisonId: session.id, prompt: "Competing candidate" }), /another window/);
    } finally {
      await service.stopTurn({ comparisonId: session.id });
      await service.whenIdle(session.id);
    }
    assert.equal(signal.aborted, true);
    const completed = await service.getComparison({ comparisonId: session.id });
    assert.equal(completed?.turns.at(-1)?.council?.error, "Stopped");
    assert.equal(completed?.running, false);
  });
});

test("five enabled provider seats are accepted and old four-model comparison limits remain", async () => {
  const seats = ["one", "two", "three", "four", "five"].map((name) => ({ model: `p/${name}` }));
  const five = { ...config, seats, chairModel: seats[0]!.model, autoRunChair: false };
  const dir = await mkdtemp(join(tmpdir(), "orvlet-council-five-"));
  const service = createModelComparisonService({ dir, generateText: async () => ({ text: "assessment" }) });
  try {
    const request = { mode: "side-by-side" as const, models: seats.map(({ model }) => model) };
    await assert.rejects(service.createComparison(request), /up to four/);
    await assert.rejects(service.createComparison({ ...request, models: request.models.slice(1), config: five }), /match/);
    const session = await service.createComparison({ ...request, config: five });
    await service.sendPrompt({ ...workspace, comparisonId: session.id, prompt: "Assess." });
    await service.whenIdle(session.id);
    const turn = (await service.getComparison({ comparisonId: session.id }))?.turns[0];
    assert.equal(turn?.answers.filter(({ status }) => status === "done").length, 5);
    assert.equal(turn?.council, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("manual synthesis uses the round's saved rubric and refuses a changed rerun config", async () => {
  const manual = { ...config, autoRunChair: false };
  await withService(async ({ querySource }) => ({
    text: querySource === MODEL_COUNCIL_QUERY_SOURCE ? JSON.stringify(verdict(9.5)) : "independent assessment",
  }), async (service) => {
    const session = await service.createComparison({ mode: "side-by-side", models, config: manual });
    const admitted = await service.sendPrompt({ ...workspace, comparisonId: session.id, prompt: "Candidate" });
    await service.whenIdle(session.id);
    const request = { ...workspace, comparisonId: session.id, turnId: admitted.turns[0]!.id, chairModel: config.chairModel };
    await assert.rejects(service.runCouncil({ ...request, config: { ...manual, targetBar: 10 } }), /saved rubric/);
    const pending = await service.runCouncil({ ...request, config: manual });
    assert.equal(pending.councilRunningTurnId, request.turnId);
    await service.whenIdle(session.id);
    const saved = await service.getComparison({ comparisonId: session.id });
    assert.equal(saved?.turns[0]?.council?.barPassed, true);
    assert.equal(saved?.turns[0]?.council?.rubricScores?.length, config.seats.length * config.rubric.length);
  });
});
