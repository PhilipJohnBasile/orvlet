// Model council (specs/model-council.md): the shared chair prompt and reply parsing, and the
// Local Host service over a temporary folder with a scripted text generator.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MODEL_COUNCIL_QUERY_SOURCE,
  buildCouncilPrompt,
  parseCouncilReply,
  toModelComparisonView,
  type ModelComparison,
} from "../packages/shared/src/model-comparisons.ts";
import { createModelComparisonService } from "../packages/services/src/model-comparisons/modelComparisonService.ts";

const REF = { workspacePath: "/tmp/project" };

const CHAIR_JSON = JSON.stringify({
  consensus: "Both say four.",
  disagreements: ["Only one shows the working."],
  scores: [
    { delegate: 1, score: 9, rationale: "Complete and clear." },
    { delegate: 2, score: 7.5, rationale: "Right, but terse." },
  ],
  recommendation: "Use the first answer shown to the chair.",
});

// ── Shared: chair prompt ────────────────────────────────────────────────────

test("the chair prompt anonymizes delegates in the given label order and lists failures", () => {
  const prompt = buildCouncilPrompt(
    "What is 2+2?",
    [
      { modelIndex: 0, status: "done", text: "Alpha answer" },
      { modelIndex: 1, status: "done", text: "Beta answer" },
      { modelIndex: 2, status: "error", text: "" },
    ],
    [1, 2, 0],
  );
  assert.match(prompt, /What is 2\+2\?/);
  assert.ok(prompt.indexOf("Delegate 1:\nBeta answer") >= 0, "label order decides who is Delegate 1");
  assert.ok(prompt.indexOf("Delegate 3:\nAlpha answer") >= 0);
  assert.match(prompt, /Delegate 2:\n\(This delegate failed to answer\.\)/);
  assert.doesNotMatch(prompt, /cloud\/|local\/|modelIndex|duration|tokens/i);
  assert.match(prompt, /single JSON object/);
  assert.match(prompt, /Delegate 1 to Delegate 3/);
});

// ── Shared: reply parsing ───────────────────────────────────────────────────

test("the chair reply is extracted from prose and its scores map back to models", () => {
  const parsed = parseCouncilReply(`Here is my verdict: ${CHAIR_JSON} That is all.`, [1, 0]);
  assert.deepEqual(parsed, {
    consensus: "Both say four.",
    disagreements: ["Only one shows the working."],
    // Delegate 1 was model index 1, Delegate 2 was model index 0; scores return in model order.
    scores: [
      { modelIndex: 0, score: 7.5, rationale: "Right, but terse." },
      { modelIndex: 1, score: 9, rationale: "Complete and clear." },
    ],
    recommendation: "Use the first answer shown to the chair.",
  });
  // Braces inside strings do not end the object early.
  const braced = JSON.stringify({
    consensus: "Use {curly} braces } here.",
    disagreements: [],
    scores: [
      { delegate: 1, score: 5, rationale: "ok" },
      { delegate: 2, score: 6, rationale: "ok" },
    ],
    recommendation: "Either.",
  });
  assert.equal(parseCouncilReply(braced, [0, 1])?.consensus, "Use {curly} braces } here.");
});

test("unreadable chair replies are rejected, never repaired", () => {
  const order = [0, 1];
  const reply = (overrides: Record<string, unknown>) =>
    JSON.stringify({
      consensus: "c",
      disagreements: [],
      scores: [
        { delegate: 1, score: 5, rationale: "r" },
        { delegate: 2, score: 6, rationale: "r" },
      ],
      recommendation: "r",
      ...overrides,
    });
  assert.equal(parseCouncilReply("No JSON at all.", order), null, "no object");
  assert.equal(parseCouncilReply("{ not json", order), null, "not JSON");
  assert.equal(parseCouncilReply(reply({ scores: [{ delegate: 1, score: 5, rationale: "r" }] }), order), null, "a delegate is missing");
  assert.equal(
    parseCouncilReply(
      reply({
        scores: [
          { delegate: 1, score: 5, rationale: "r" },
          { delegate: 1, score: 6, rationale: "r" },
        ],
      }),
      order,
    ),
    null,
    "a delegate is scored twice",
  );
  assert.equal(parseCouncilReply(reply({ scores: [{ delegate: 3, score: 5, rationale: "r" }, { delegate: 2, score: 6, rationale: "r" }] }), order), null, "an unknown delegate");
  assert.equal(parseCouncilReply(reply({ scores: [{ delegate: 1, score: 0, rationale: "r" }, { delegate: 2, score: 6, rationale: "r" }] }), order), null, "score below 1");
  assert.equal(parseCouncilReply(reply({ scores: [{ delegate: 1, score: 10.5, rationale: "r" }, { delegate: 2, score: 6, rationale: "r" }] }), order), null, "score above 10");
  assert.equal(parseCouncilReply(reply({ consensus: "x".repeat(4001) }), order), null, "consensus over its cap");
  assert.equal(parseCouncilReply(reply({ recommendation: "x".repeat(4001) }), order), null, "recommendation over its cap");
  assert.equal(parseCouncilReply(reply({ disagreements: Array.from({ length: 13 }, () => "d") }), order), null, "too many disagreements");
  assert.equal(parseCouncilReply(reply({ disagreements: ["x".repeat(1001)] }), order), null, "a disagreement over its cap");
  assert.equal(
    parseCouncilReply(reply({ scores: [{ delegate: 1, score: 5, rationale: "x".repeat(501) }, { delegate: 2, score: 6, rationale: "r" }] }), order),
    null,
    "a rationale over its cap",
  );
  assert.equal(parseCouncilReply(reply({ extra: true }), order), null, "an unexpected field");
  assert.ok(parseCouncilReply(reply({ scores: [{ delegate: 1, score: 1, rationale: "r" }, { delegate: 2, score: 10, rationale: "r" }] }), order), "the score bounds themselves pass");
});

test("an unvoted blind turn's verdict never reaches the renderer view", () => {
  const stored: ModelComparison = {
    version: 1,
    id: "abcdefgh-3",
    title: "t",
    mode: "blind",
    models: ["cloud/a", "cloud/b"],
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    turns: [
      {
        id: "t1",
        prompt: "p",
        createdAt: 1,
        order: [1, 0],
        answers: [
          { modelIndex: 0, status: "done", text: "Alpha answer" },
          { modelIndex: 1, status: "done", text: "Beta answer" },
        ],
        council: {
          status: "done",
          chairModel: "cloud/a",
          createdAt: 2,
          consensus: "Secret consensus",
          disagreements: [],
          scores: [
            { modelIndex: 0, score: 7.5, rationale: "r" },
            { modelIndex: 1, score: 9, rationale: "r" },
          ],
          recommendation: "Secret pick",
        },
      },
    ],
  };
  const before = toModelComparisonView(stored, false);
  assert.equal(before.turns[0]?.council, undefined);
  assert.doesNotMatch(JSON.stringify(before), /Secret/);
  const voted: ModelComparison = {
    ...stored,
    turns: stored.turns.map((turn) => ({ ...turn, vote: { verdict: "a" as const, votedAt: 3 } })),
  };
  const after = toModelComparisonView(voted, false);
  assert.equal(after.turns[0]?.council?.consensus, "Secret consensus");
  assert.deepEqual(
    after.turns[0]?.council?.scores?.map((score) => [score.model, score.score]),
    [["cloud/a", 7.5], ["cloud/b", 9]],
  );
});

// ── Service ─────────────────────────────────────────────────────────────────

const ANSWERS: Record<string, string> = {
  "cloud/a": "Alpha answer",
  "cloud/b": "Beta answer",
  "local/b": "Beta answer",
};

async function withCouncilService(
  run: (context: {
    dir: string;
    service: ReturnType<typeof createModelComparisonService>;
    calls: Array<{ model: string; querySource: string; messages: Array<{ content: string }> }>;
    releaseChair: () => void;
    setChairReply: (reply: string) => void;
  }) => Promise<void>,
  options: {
    chairReply?: string;
    holdChair?: boolean;
    holdDelegate?: string;
    shuffleDelegates?: (modelIndexes: number[]) => number[];
    chairUsage?: { inputTokens?: number; outputTokens?: number };
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-council-"));
  const calls: Array<{ model: string; querySource: string; messages: Array<{ content: string }> }> = [];
  let chairReply = options.chairReply ?? CHAIR_JSON;
  let releaseChair: () => void = () => undefined;
  const chairGate = new Promise<void>((resolve) => {
    releaseChair = resolve;
  });
  let releaseDelegate: () => void = () => undefined;
  const delegateGate = new Promise<void>((resolve) => {
    releaseDelegate = resolve;
  });
  let clock = 1_000;
  const service = createModelComparisonService({
    dir,
    now: () => (clock += 500),
    pickFirst: () => 1,
    shuffleDelegates: options.shuffleDelegates ?? ((indexes) => [...indexes].reverse()),
    isLocalModel: (model) => model.startsWith("local/"),
    isConfiguredModel: (model) => !model.startsWith("gone/"),
    generateText: async ({ selection, messages, querySource, signal }) => {
      const model = `${selection.providerId}/${selection.modelId}`;
      calls.push({ model, querySource, messages: messages as Array<{ content: string }> });
      if (querySource === MODEL_COUNCIL_QUERY_SOURCE) {
        if (options.holdChair) await chairGate;
        return { text: chairReply, usage: options.chairUsage ?? { inputTokens: 20, outputTokens: 80 } };
      }
      if (options.holdDelegate === model) {
        await Promise.race([
          delegateGate,
          new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
        ]);
      }
      if (model === "cloud/broken") throw new Error("HTTP 500 from provider");
      return { text: ANSWERS[model] ?? "An answer", usage: { inputTokens: 10, outputTokens: 50 } };
    },
  });
  try {
    await run({
      dir,
      service,
      calls,
      releaseChair: () => {
        releaseChair();
        releaseDelegate();
      },
      setChairReply: (reply) => {
        chairReply = reply;
      },
    });
  } finally {
    service.disposeAll();
    releaseChair();
    releaseDelegate();
    await rm(dir, { recursive: true, force: true });
  }
}

async function finishedComparison(
  service: ReturnType<typeof createModelComparisonService>,
  mode: "side-by-side" | "blind" = "side-by-side",
  models = ["cloud/a", "local/b"],
) {
  const created = await service.createComparison({ mode, models });
  await service.sendPrompt({ ...REF, comparisonId: created.id, prompt: "What is 2+2?" });
  await service.whenIdle(created.id);
  const view = (await service.getComparison({ comparisonId: created.id }))!;
  return { id: created.id, turnId: view.turns[0]!.id };
}

test("a comparison started from a conversation persists its origin (row 3229)", async () => {
  await withCouncilService(async ({ service }) => {
    const origin = { sessionId: "session-row3229", workspaceKey: "workspace-row3229" };
    const created = await service.createComparison({
      mode: "side-by-side",
      models: ["cloud/a", "cloud/b"],
      title: "About: the conversation",
      origin,
    });
    assert.deepEqual(created.origin, origin);
    const stored = await service.getComparison({ comparisonId: created.id });
    assert.deepEqual(stored?.origin, origin, "the origin survives the file round trip");
    const plain = await service.createComparison({ mode: "side-by-side", models: ["cloud/a", "cloud/b"] });
    assert.equal(plain.origin, undefined, "a Compare-page comparison has no conversation origin");
  });
});

test("a council stores a pending verdict, then the chair's verdict with scores mapped to models", async () => {
  await withCouncilService(async ({ dir, service, calls }) => {
    const { id, turnId } = await finishedComparison(service);
    const events: string[] = [];
    service.onDidChangeComparison((change) => events.push(change.comparisonId));
    const admitted = await service.runCouncil({ ...REF, comparisonId: id, turnId, chairModel: "cloud/a" });
    assert.equal(admitted.turns[0]?.council?.status, "pending");
    assert.equal(admitted.turns[0]?.council?.chairModel, "cloud/a");
    await service.whenIdle(id);
    const view = (await service.getComparison({ comparisonId: id }))!;
    const verdict = view.turns[0]?.council;
    assert.equal(verdict?.status, "done");
    assert.equal(verdict?.consensus, "Both say four.");
    assert.deepEqual(verdict?.disagreements, ["Only one shows the working."]);
    assert.equal(verdict?.recommendation, "Use the first answer shown to the chair.");
    // The injected shuffle reversed the labels: Delegate 1 (score 9) was local/b.
    assert.deepEqual(
      verdict?.scores?.map((score) => [score.model, score.score]),
      [["cloud/a", 7.5], ["local/b", 9]],
    );
    assert.deepEqual([verdict?.inputTokens, verdict?.outputTokens], [20, 80]);
    assert.ok((verdict?.durationMs ?? 0) > 0);
    assert.equal(verdict?.tokensPerSecond, 80_000 / verdict!.durationMs!);
    const chairCall = calls.find((call) => call.querySource === MODEL_COUNCIL_QUERY_SOURCE)!;
    assert.equal(chairCall.model, "cloud/a");
    assert.equal(chairCall.messages.length, 1);
    const chairPrompt = chairCall.messages[0]!.content;
    assert.doesNotMatch(chairPrompt, /cloud\/a|local\/b/, "the chair never sees model names");
    assert.ok(chairPrompt.indexOf("Delegate 1:\nBeta answer") >= 0, "the shuffled order put local/b first");
    assert.ok(events.length >= 2, "the pending and finished verdicts each fired a change");
    const stored = JSON.parse(await readFile(join(dir, `${id}.json`), "utf8"));
    assert.equal(stored.turns[0].council.status, "done");
    assert.deepEqual(
      stored.turns[0].council.scores.map((score: { modelIndex: number }) => score.modelIndex),
      [0, 1],
    );
  });
});

test("eligibility: unknown turn, too few answers, a running turn, remote workspace and a bad chair id are refused", async () => {
  await withCouncilService(
    async ({ service, releaseChair }) => {
      const created = await service.createComparison({ mode: "side-by-side", models: ["cloud/a", "local/b"] });
      await assert.rejects(service.runCouncil({ ...REF, comparisonId: created.id, turnId: "nope", chairModel: "cloud/a" }), /Unknown turn/);
      await assert.rejects(service.runCouncil({ ...REF, comparisonId: created.id, turnId: "nope", chairModel: "no-slash" }), /provider\/model/);
      const admitted = await service.sendPrompt({ ...REF, comparisonId: created.id, prompt: "Go" });
      const turnId = admitted.turns[0]!.id;
      await assert.rejects(service.runCouncil({ ...REF, comparisonId: created.id, turnId, chairModel: "cloud/a" }), /Wait for the current answers/);
      releaseChair();
      await service.whenIdle(created.id);
      await assert.rejects(
        service.runCouncil({
          workspacePath: "/remote",
          workspaceIdentity: "remote:ssh:me:host:22:/remote",
          comparisonId: created.id,
          turnId,
          chairModel: "cloud/a",
        }),
        /this Mac only/,
      );

      const thin = await service.createComparison({ mode: "side-by-side", models: ["cloud/a", "cloud/broken"] });
      await service.sendPrompt({ ...REF, comparisonId: thin.id, prompt: "Hi" });
      await service.whenIdle(thin.id);
      const thinTurn = (await service.getComparison({ comparisonId: thin.id }))!.turns[0]!.id;
      await assert.rejects(service.runCouncil({ ...REF, comparisonId: thin.id, turnId: thinTurn, chairModel: "cloud/a" }), /at least two completed answers/);
    },
    { holdDelegate: "local/b" },
  );
});

test("a blind turn's council waits for the vote, then the verdict is revealed with the models", async () => {
  await withCouncilService(async ({ service }) => {
    const { id, turnId } = await finishedComparison(service, "blind", ["cloud/a", "cloud/b"]);
    await assert.rejects(service.runCouncil({ ...REF, comparisonId: id, turnId, chairModel: "cloud/b" }), /Vote on this turn before running a council/);
    await service.vote({ comparisonId: id, turnId, verdict: "tie" });
    await service.runCouncil({ ...REF, comparisonId: id, turnId, chairModel: "cloud/b" });
    await service.whenIdle(id);
    const view = (await service.getComparison({ comparisonId: id }))!;
    assert.equal(view.turns[0]?.council?.status, "done");
    assert.deepEqual(
      view.turns[0]?.council?.scores?.map((score) => score.model),
      ["cloud/a", "cloud/b"],
    );
    // Council scores never feed the leaderboard: only the vote counts.
    const board = await service.leaderboard();
    assert.deepEqual(board.standings.map((entry) => entry.ties), [1, 1]);
  });
});

test("an unconfigured chair is an error verdict and is never called; a bad reply is an error verdict with its counts", async () => {
  await withCouncilService(async ({ service, calls, setChairReply }) => {
    const { id, turnId } = await finishedComparison(service);
    await service.runCouncil({ ...REF, comparisonId: id, turnId, chairModel: "gone/x" });
    await service.whenIdle(id);
    let verdict = (await service.getComparison({ comparisonId: id }))!.turns[0]?.council;
    assert.deepEqual([verdict?.status, verdict?.error, verdict?.chairModel], ["error", "Model not configured", "gone/x"]);
    assert.equal(calls.filter((call) => call.querySource === MODEL_COUNCIL_QUERY_SOURCE).length, 0, "the chair was not called");

    setChairReply("I cannot decide.");
    await service.runCouncil({ ...REF, comparisonId: id, turnId, chairModel: "cloud/a" });
    await service.whenIdle(id);
    verdict = (await service.getComparison({ comparisonId: id }))!.turns[0]?.council;
    assert.deepEqual([verdict?.status, verdict?.error], ["error", "The chair's reply could not be read."]);
    assert.deepEqual([verdict?.inputTokens, verdict?.outputTokens], [20, 80], "the provider's counts are still recorded");
  });
});

test("one council at a time per comparison, stopTurn does not stop it, and a re-run replaces the verdict", async () => {
  await withCouncilService(
    async ({ service, releaseChair, setChairReply }) => {
      const { id, turnId } = await finishedComparison(service);
      const admitted = await service.runCouncil({ ...REF, comparisonId: id, turnId, chairModel: "cloud/a" });
      assert.equal(admitted.turns[0]?.council?.status, "pending");
      await assert.rejects(service.runCouncil({ ...REF, comparisonId: id, turnId, chairModel: "local/b" }), /already running/);
      await service.stopTurn({ comparisonId: id });
      releaseChair();
      await service.whenIdle(id);
      const first = (await service.getComparison({ comparisonId: id }))!.turns[0]?.council;
      assert.equal(first?.status, "done", "the chair finished despite Stop");
      assert.equal(first?.consensus, "Both say four.");

      setChairReply(CHAIR_JSON.replace("Both say four.", "Both still say four."));
      const again = await service.runCouncil({ ...REF, comparisonId: id, turnId, chairModel: "local/b" });
      assert.equal(again.turns[0]?.council?.status, "pending");
      assert.equal(again.turns[0]?.council?.consensus, undefined, "the old verdict is replaced at admission");
      await service.whenIdle(id);
      const second = (await service.getComparison({ comparisonId: id }))!.turns[0]?.council;
      assert.deepEqual([second?.status, second?.consensus, second?.chairModel], ["done", "Both still say four.", "local/b"]);
      assert.ok(second!.createdAt > first!.createdAt);
    },
    { holdChair: true },
  );
});

test("invalid chair usage counts are dropped and the verdict is kept; another window's write keeps the verdict", async () => {
  await withCouncilService(
    async ({ dir, service }) => {
      const { id, turnId } = await finishedComparison(service);
      await service.runCouncil({ ...REF, comparisonId: id, turnId, chairModel: "cloud/a" });
      await service.whenIdle(id);
      const verdict = (await service.getComparison({ comparisonId: id }))!.turns[0]?.council;
      assert.equal(verdict?.status, "done");
      assert.deepEqual([verdict?.inputTokens, verdict?.outputTokens], [undefined, 13]);

      // Another window appends a turn; this Host's next write keeps both it and the verdict.
      const file = join(dir, `${id}.json`);
      const stored = JSON.parse(await readFile(file, "utf8"));
      const otherTurn = {
        id: "other-window-turn",
        prompt: "from the other window",
        createdAt: 5,
        answers: [
          { modelIndex: 0, status: "done", text: "x" },
          { modelIndex: 1, status: "done", text: "y" },
        ],
      };
      await writeFile(file, JSON.stringify({ ...stored, revision: stored.revision + 1, turns: [...stored.turns, otherTurn] }));
      const renamed = await service.renameComparison({ comparisonId: id, title: "Mine" });
      assert.deepEqual(renamed.turns.map((turn) => turn.id), [turnId, "other-window-turn"]);
      assert.equal(renamed.turns[0]?.council?.consensus, "Both say four.");
    },
    { chairUsage: { inputTokens: -1, outputTokens: 12.6 } },
  );
});
