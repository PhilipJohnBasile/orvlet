// Model comparisons and the blind arena (specs/model-comparisons.md): the shared logic and the
// Local Host service over a temporary folder, with a scripted text generator.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  arenaLeaderboard,
  comparisonBatches,
  comparisonMessagesFor,
  BLIND_ANSWER_ERROR,
  BLIND_STOPPED_ERROR,
  eloExpected,
  toModelComparisonView,
  type ArenaVoteRecord,
  type ModelComparison,
} from "../packages/shared/src/model-comparisons.ts";
import { createModelComparisonService } from "../packages/services/src/model-comparisons/modelComparisonService.ts";

const REF = { workspacePath: "/tmp/project" };

function comparison(overrides: Partial<ModelComparison> = {}): ModelComparison {
  return {
    version: 1,
    id: "abcdefgh-1",
    title: "t",
    mode: "side-by-side",
    models: ["cloud/a", "local/b"],
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    turns: [
      {
        id: "t1",
        prompt: "first",
        createdAt: 1,
        answers: [
          { modelIndex: 0, status: "done", text: "A1" },
          { modelIndex: 1, status: "error", text: "", error: "boom" },
        ],
      },
      {
        id: "t2",
        prompt: "second",
        createdAt: 2,
        answers: [
          { modelIndex: 0, status: "done", text: "A2" },
          { modelIndex: 1, status: "done", text: "B2" },
        ],
      },
    ],
    ...overrides,
  };
}

test("each model gets only its own history, failed answers left out", () => {
  assert.deepEqual(comparisonMessagesFor(comparison(), 0, "third"), [
    { role: "user", content: "first" },
    { role: "assistant", content: "A1" },
    { role: "user", content: "second" },
    { role: "assistant", content: "A2" },
    { role: "user", content: "third" },
  ]);
  assert.deepEqual(comparisonMessagesFor(comparison(), 1, "third"), [
    { role: "user", content: "second" },
    { role: "assistant", content: "B2" },
    { role: "user", content: "third" },
  ]);
});

test("cloud models run together, local models one at a time", () => {
  const local = new Set([1, 3]);
  assert.deepEqual(comparisonBatches([0, 1, 2, 3], (index) => local.has(index)), [[0, 2], [1], [3]]);
  assert.deepEqual(comparisonBatches([0, 1], () => true), [[0], [1]]);
  assert.deepEqual(comparisonBatches([0, 1], () => false), [[0, 1]]);
});

test("the leaderboard counts wins, ties and both-bad, and rates with Elo in vote order", () => {
  const votes: ArenaVoteRecord[] = [
    { comparisonId: "c", turnId: "1", votedAt: 1, modelA: "x", modelB: "y", verdict: "a" },
    { comparisonId: "c", turnId: "2", votedAt: 2, modelA: "y", modelB: "x", verdict: "tie" },
    { comparisonId: "c", turnId: "3", votedAt: 3, modelA: "x", modelB: "z", verdict: "both_bad" },
    { comparisonId: "c", turnId: "4", votedAt: 4, modelA: "z", modelB: "y", verdict: "a" },
  ];
  const standings = arenaLeaderboard([...votes].reverse());
  const byModel = Object.fromEntries(standings.map((entry) => [entry.model, entry]));
  assert.deepEqual([byModel.x?.votes, byModel.x?.wins, byModel.x?.losses, byModel.x?.ties], [3, 1, 0, 2]);
  assert.deepEqual([byModel.y?.votes, byModel.y?.wins, byModel.y?.losses, byModel.y?.ties], [3, 0, 2, 1]);
  assert.equal(byModel.x?.winRate, 2 / 3);
  // First vote: both at 1000, x wins → x 1016, y 984.
  const afterFirst = arenaLeaderboard(votes.slice(0, 1));
  assert.deepEqual(afterFirst.map((entry) => [entry.model, entry.rating]), [["x", 1016], ["y", 984]]);
  // Reproducible and sorted by rating.
  assert.deepEqual(arenaLeaderboard(votes), standings);
  assert.ok(standings.every((entry, index) => index === 0 || standings[index - 1]!.rating >= entry.rating));
  assert.equal(eloExpected(1000, 1000), 0.5);
});

async function withService(
  run: (context: {
    dir: string;
    service: ReturnType<typeof createModelComparisonService>;
    calls: Array<{ model: string; messages: unknown[] }>;
    release: () => void;
  }) => Promise<void>,
  options: { pickFirst?: () => number; pickRunFirst?: () => number; holdModel?: string } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-comparisons-"));
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let clock = 1_000;
  const service = createModelComparisonService({
    dir,
    now: () => (clock += 500),
    pickFirst: options.pickFirst ?? (() => 1),
    ...(options.pickRunFirst ? { pickRunFirst: options.pickRunFirst } : {}),
    isLocalModel: (model) => model.startsWith("local/"),
    isConfiguredModel: (model) => !model.startsWith("gone/"),
    generateText: async ({ selection, messages, signal }) => {
      const model = `${selection.providerId}/${selection.modelId}`;
      calls.push({ model, messages });
      if (options.holdModel === model) {
        await Promise.race([
          held,
          new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
        ]);
      }
      if (model === "cloud/broken") throw new Error("HTTP 500 from provider");
      return { text: `answer from ${model} to ${String((messages.at(-1) as { content: string }).content)}`, usage: { inputTokens: 10, outputTokens: 50 } };
    },
  });
  try {
    await run({ dir, service, calls, release });
  } finally {
    service.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
}

test("a side-by-side comparison persists answers with tokens and speed", async () => {
  await withService(async ({ dir, service, calls }) => {
    const created = await service.createComparison({ mode: "side-by-side", models: ["cloud/a", "local/b", "cloud/broken"] });
    const events: string[] = [];
    service.onDidChangeComparison((change) => events.push(change.comparisonId));
    await service.sendPrompt({ ...REF, comparisonId: created.id, prompt: "What is 2+2?\nExplain." });
    await service.whenIdle(created.id);
    const view = (await service.getComparison({ comparisonId: created.id }))!;
    assert.equal(view.title, "What is 2+2?");
    assert.equal(view.running, false);
    assert.deepEqual(view.models, ["cloud/a", "local/b", "cloud/broken"]);
    const [a, b, broken] = view.turns[0]!.answers;
    assert.equal(a?.text, "answer from cloud/a to What is 2+2?\nExplain.");
    assert.equal(a?.outputTokens, 50);
    assert.ok((a?.durationMs ?? 0) > 0);
    assert.equal(a?.tokensPerSecond, 50_000 / a!.durationMs!);
    assert.equal(b?.status, "done");
    assert.equal(broken?.status, "error");
    assert.match(broken?.error ?? "", /HTTP 500/);
    // Cloud models first (together), then the local one.
    assert.deepEqual(calls.map((call) => call.model), ["cloud/a", "cloud/broken", "local/b"]);
    assert.ok(events.length >= 4);
    // A second turn: each model only gets its own history.
    await service.sendPrompt({ ...REF, comparisonId: created.id, prompt: "And 3+3?" });
    await service.whenIdle(created.id);
    const second = calls.filter((call) => call.model === "local/b").at(-1)!;
    assert.deepEqual(second.messages.map((message) => (message as { content: string }).content), [
      "What is 2+2?\nExplain.",
      "answer from local/b to What is 2+2?\nExplain.",
      "And 3+3?",
    ]);
    const brokenSecond = calls.filter((call) => call.model === "cloud/broken").at(-1)!;
    assert.equal(brokenSecond.messages.length, 1, "a failed answer is not part of the history");
    const stored = JSON.parse(await readFile(join(dir, `${created.id}.json`), "utf8"));
    assert.equal(stored.turns.length, 2);
    assert.ok(stored.revision >= 6);
    assert.deepEqual((await service.listComparisons()).map((summary) => summary.turnCount), [2]);
  });
});

test("an unconfigured model is an error, not a substitute; the prompt and remote workspaces are checked", async () => {
  await withService(async ({ service, calls }) => {
    const created = await service.createComparison({ mode: "side-by-side", models: ["cloud/a", "gone/x"] });
    await assert.rejects(service.sendPrompt({ ...REF, comparisonId: created.id, prompt: "  " }), /Write a prompt/);
    await assert.rejects(
      service.sendPrompt({ workspacePath: "/remote", workspaceIdentity: "remote:ssh:me:host:22:/remote", comparisonId: created.id, prompt: "hi" }),
      /this Mac only/,
    );
    await service.sendPrompt({ ...REF, comparisonId: created.id, prompt: "hi" });
    await service.whenIdle(created.id);
    const view = (await service.getComparison({ comparisonId: created.id }))!;
    assert.equal(view.turns[0]?.answers[1]?.error, "Model not configured");
    assert.deepEqual(calls.map((call) => call.model), ["cloud/a"]);
    await assert.rejects(service.createComparison({ mode: "blind", models: ["cloud/a", "cloud/b", "cloud/c"] }), /exactly two/);
    await assert.rejects(service.createComparison({ mode: "side-by-side", models: ["cloud/a", "cloud/a"] }), /different models/);
  });
});

test("blind turns hide identities and numbers until the vote, then reveal them", async () => {
  await withService(
    async ({ service }) => {
      const created = await service.createComparison({ mode: "blind", models: ["cloud/a", "cloud/b"] });
      assert.equal(created.models, null, "the models are withheld before any vote");
      await service.sendPrompt({ ...REF, comparisonId: created.id, prompt: "Write a haiku" });
      await service.whenIdle(created.id);
      const before = (await service.getComparison({ comparisonId: created.id }))!;
      const turn = before.turns[0]!;
      assert.deepEqual(turn.answers.map((answer) => answer.slot), ["A", "B"]);
      assert.ok(turn.answers.every((answer) => answer.model === null && answer.durationMs === undefined && answer.outputTokens === undefined));
      // pickFirst() = 1: model index 1 (cloud/b) is Response A.
      assert.match(turn.answers[0]!.text, /cloud\/b/);
      assert.equal(turn.canVote, true);
      assert.doesNotMatch(JSON.stringify(await service.listComparisons()), /cloud\/a|cloud\/b/);
      const after = await service.vote({ comparisonId: created.id, turnId: turn.id, verdict: "a", note: " crisp " });
      assert.deepEqual(after.models, ["cloud/a", "cloud/b"]);
      assert.deepEqual(after.turns[0]!.answers.map((answer) => answer.model), ["cloud/b", "cloud/a"]);
      assert.equal(after.turns[0]!.answers[0]!.outputTokens, 50);
      assert.equal(after.turns[0]!.vote?.note, "crisp");
      await assert.rejects(service.vote({ comparisonId: created.id, turnId: turn.id, verdict: "b" }), /already has a vote/);
      const board = await service.leaderboard();
      assert.deepEqual(board.standings.map((entry) => [entry.model, entry.wins, entry.losses]), [["cloud/b", 1, 0], ["cloud/a", 0, 1]]);
      assert.equal(board.votes[0]?.modelA, "cloud/b");
      assert.equal(board.votes[0]?.verdict, "a");
    },
  );
});

test("a turn is voted only when both answers are done; Stop ends the running requests", async () => {
  await withService(
    async ({ service, release }) => {
      const created = await service.createComparison({ mode: "blind", models: ["cloud/a", "cloud/slow"] });
      const admitted = await service.sendPrompt({ ...REF, comparisonId: created.id, prompt: "Go" });
      assert.equal(admitted.running, true);
      await assert.rejects(service.sendPrompt({ ...REF, comparisonId: created.id, prompt: "Again" }), /Wait for the current answers/);
      await assert.rejects(service.vote({ comparisonId: created.id, turnId: admitted.turns[0]!.id, verdict: "tie" }), /both answers/);
      await service.stopTurn({ comparisonId: created.id });
      await service.whenIdle(created.id);
      release();
      const view = (await service.getComparison({ comparisonId: created.id }))!;
      // Blind before the vote: both slots show the same neutral stopped state.
      assert.deepEqual(
        view.turns[0]!.answers.map((answer) => [answer.status, answer.text, answer.error]),
        [["error", "", BLIND_STOPPED_ERROR], ["error", "", BLIND_STOPPED_ERROR]],
      );
      assert.equal(view.turns[0]!.canVote, false);
    },
    { holdModel: "cloud/slow" },
  );
});

test("presets, rename, delete, and another window's changes are kept", async () => {
  await withService(async ({ dir, service }) => {
    const presets = await service.savePreset({ name: "Local vs cloud", mode: "side-by-side", models: ["cloud/a", "local/b"] });
    assert.equal(presets.length, 1);
    assert.equal((await service.savePreset({ name: "Local vs cloud", mode: "blind", models: ["cloud/a", "local/b"] })).length, 1, "same name replaces");
    assert.deepEqual(await service.deletePreset({ presetId: (await service.listPresets())[0]!.id }), []);

    const created = await service.createComparison({ mode: "side-by-side", models: ["cloud/a", "local/b"] });
    const renamed = await service.renameComparison({ comparisonId: created.id, title: "  My comparison  " });
    assert.equal(renamed.title, "My comparison");
    // Another window appends a turn; this Host's next write keeps it.
    const file = join(dir, `${created.id}.json`);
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
    await writeFile(file, JSON.stringify({ ...stored, revision: stored.revision + 1, turns: [otherTurn] }));
    const mine = await service.renameComparison({ comparisonId: created.id, title: "Mine" });
    assert.equal(mine.title, "Mine");
    assert.deepEqual(mine.turns.map((turn) => turn.id), ["other-window-turn"]);
    assert.equal(JSON.parse(await readFile(file, "utf8")).revision, stored.revision + 2);
    await service.deleteComparison({ comparisonId: created.id });
    assert.equal(await service.getComparison({ comparisonId: created.id }), null);
    assert.deepEqual(await service.listComparisons(), []);
  });
});

// ── Blindness of progress and errors, request validation (review fixes) ─────

function blindTurn(answers: ModelComparison["turns"][number]["answers"], vote?: ModelComparison["turns"][number]["vote"]): ModelComparison {
  return comparison({
    mode: "blind",
    models: ["local/a", "local/b"],
    turns: [{ id: "t1", prompt: "p", createdAt: 1, order: [1, 0], answers, ...(vote ? { vote } : {}) }],
  });
}

test("a blind turn reports both slots pending until neither answer is", () => {
  const running = toModelComparisonView(
    blindTurn([
      { modelIndex: 0, status: "done", text: "first answer" },
      { modelIndex: 1, status: "pending", text: "" },
    ]),
    true,
  );
  assert.deepEqual(
    running.turns[0]!.answers.map((answer) => [answer.slot, answer.status, answer.text]),
    [["A", "pending", ""], ["B", "pending", ""]],
  );
  assert.equal(running.turns[0]!.canVote, false);
  const settled = toModelComparisonView(
    blindTurn([
      { modelIndex: 0, status: "done", text: "first answer" },
      { modelIndex: 1, status: "done", text: "second answer" },
    ]),
    false,
  );
  assert.deepEqual(settled.turns[0]!.answers.map((answer) => answer.text), ["second answer", "first answer"]);
});

test("a failed blind answer does not show the provider's message until the vote", () => {
  const failed: ModelComparison["turns"][number]["answers"] = [
    { modelIndex: 0, status: "error", text: "", error: "local/a: model file missing" },
    { modelIndex: 1, status: "done", text: "fine" },
  ];
  const before = toModelComparisonView(blindTurn(failed), false);
  assert.deepEqual(before.turns[0]!.answers.map((answer) => answer.error), [undefined, BLIND_ANSWER_ERROR]);
  assert.doesNotMatch(JSON.stringify(before), /local\/a|model file/);
  const after = toModelComparisonView(blindTurn(failed, { verdict: "both_bad", votedAt: 5 }), false);
  assert.deepEqual(after.turns[0]!.answers.map((answer) => answer.error), [undefined, "local/a: model file missing"]);
});

test("a stopped blind turn shows the same neutral state on both slots until the vote", () => {
  // The cloud model answered, the local one was stopped: nothing may tell which slot is which.
  const answers: ModelComparison["turns"][number]["answers"] = [
    { modelIndex: 0, status: "done", text: "cloud answer" },
    { modelIndex: 1, status: "error", text: "", error: "Stopped" },
  ];
  const before = toModelComparisonView(blindTurn(answers), false);
  assert.deepEqual(
    before.turns[0]!.answers.map((answer) => [answer.slot, answer.status, answer.text, answer.error]),
    [["A", "error", "", BLIND_STOPPED_ERROR], ["B", "error", "", BLIND_STOPPED_ERROR]],
  );
  const after = toModelComparisonView(blindTurn(answers, { verdict: "tie", votedAt: 5 }), false);
  assert.deepEqual(after.turns[0]!.answers.map((answer) => answer.error), ["Stopped", undefined]);
});

test("invalid usage from a provider is dropped and the answer is kept", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-comparisons-usage-"));
  const service = createModelComparisonService({
    dir,
    generateText: async ({ selection }) => ({
      text: `answer from ${selection.modelId}`,
      usage: selection.modelId === "a" ? { inputTokens: -1, outputTokens: 12.6 } : { inputTokens: Number.NaN, outputTokens: 1e300 },
    }),
  });
  try {
    const created = await service.createComparison({ mode: "side-by-side", models: ["cloud/a", "cloud/b"] });
    await service.sendPrompt({ ...REF, comparisonId: created.id, prompt: "Hi" });
    await service.whenIdle(created.id);
    const [a, b] = (await service.getComparison({ comparisonId: created.id }))!.turns[0]!.answers;
    assert.deepEqual([a?.status, a?.text, a?.inputTokens, a?.outputTokens], ["done", "answer from a", undefined, 13]);
    assert.deepEqual([b?.status, b?.text, b?.inputTokens, b?.outputTokens], ["done", "answer from b", undefined, undefined]);
  } finally {
    service.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test("two local blind models run in an order drawn again every turn", async () => {
  const draws = [0, 1, 1, 0];
  await withService(
    async ({ service, calls }) => {
      const created = await service.createComparison({ mode: "blind", models: ["local/a", "local/b"] });
      for (const prompt of ["one", "two", "three", "four"]) {
        await service.sendPrompt({ ...REF, comparisonId: created.id, prompt });
        await service.whenIdle(created.id);
      }
      const firstPerTurn = [0, 2, 4, 6].map((index) => calls[index]!.model);
      assert.deepEqual(firstPerTurn, ["local/a", "local/b", "local/b", "local/a"]);
    },
    { pickRunFirst: () => draws.shift() ?? 0 },
  );
});

test("invalid requests are refused without writing, and an unreadable file is skipped", async () => {
  await withService(async ({ dir, service }) => {
    const created = await service.createComparison({ mode: "blind", models: ["cloud/a", "cloud/b"] });
    const file = join(dir, `${created.id}.json`);
    const bad = (value: unknown) => value as never;
    await assert.rejects(service.createComparison({ mode: bad("arena"), models: ["cloud/a", "cloud/b"] }));
    await assert.rejects(service.createComparison({ mode: "side-by-side", models: bad(["cloud/a", 7]) }));
    await assert.rejects(service.createComparison({ mode: "side-by-side", models: ["cloud/a", "cloud/b"], reasoningLevels: bad([{}, null]) }));
    assert.equal((await service.listComparisons()).length, 1, "nothing invalid was created");
    await service.sendPrompt({ ...REF, comparisonId: created.id, prompt: "Hi" });
    await service.whenIdle(created.id);
    const turnId = (await service.getComparison({ comparisonId: created.id }))!.turns[0]!.id;
    const before = await readFile(file, "utf8");
    await assert.rejects(service.vote({ comparisonId: created.id, turnId, verdict: bad("great") }));
    await assert.rejects(service.vote({ comparisonId: created.id, turnId, verdict: "a", note: bad(42) }));
    await assert.rejects(service.sendPrompt({ ...REF, comparisonId: created.id, prompt: bad({ text: "x" }) }));
    await assert.rejects(service.renameComparison({ comparisonId: created.id, title: bad(null) }));
    assert.equal(await readFile(file, "utf8"), before, "the file is unchanged");
    assert.ok(await service.getComparison({ comparisonId: created.id }), "the comparison is still readable");
    await writeFile(join(dir, "zzzzzzzz-broken.json"), "{ not json");
    assert.deepEqual((await service.listComparisons()).map((summary) => summary.id), [created.id]);
    assert.equal(await service.getComparison({ comparisonId: "zzzzzzzz-broken" }), null);
  });
});

test("two sends at the same moment admit one turn", async () => {
  await withService(
    async ({ service, release }) => {
      const created = await service.createComparison({ mode: "side-by-side", models: ["cloud/a", "cloud/slow"] });
      const results = await Promise.allSettled([
        service.sendPrompt({ ...REF, comparisonId: created.id, prompt: "one" }),
        service.sendPrompt({ ...REF, comparisonId: created.id, prompt: "two" }),
      ]);
      assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
      release();
      await service.whenIdle(created.id);
      assert.equal((await service.getComparison({ comparisonId: created.id }))!.turns.length, 1);
    },
    { holdModel: "cloud/slow" },
  );
});
