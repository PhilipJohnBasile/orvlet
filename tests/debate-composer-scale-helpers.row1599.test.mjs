// Row 1599 composer-scale fixture helpers: availability, seating and fingerprint rules.
// Run with: node --test tests/debate-composer-scale-helpers.row1599.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_DISTINCT_MODELS,
  ROOM_TURN_CEILING,
  chooseModels,
  debateMaxTurns,
  expectedSpeakerTurns,
  isLoopbackBase,
  normalizeMessageText,
  ollamaProviderConfig,
  parseServedModels,
  planDebateSeats,
  seatsInRowOrder,
  skipReason,
  transcriptFingerprint,
} from "./fixtures/debate-composer-scale.row1599-helpers.mjs";

const TAGS = {
  models: [
    { name: "big:latest", size: 30_000 },
    { name: "small:latest", size: 1_000 },
    { name: "mid:latest", size: 8_000 },
    { name: "small:latest", size: 1_000 },
    { name: "  ", size: 5 },
    { size: 9 },
    { name: "nosize:latest" },
  ],
};
const SERVED = parseServedModels(TAGS);

test("served models are deduped, named and sorted smallest first", () => {
  assert.deepEqual(
    SERVED.map((model) => model.name),
    ["nosize:latest", "small:latest", "mid:latest", "big:latest"],
  );
  assert.deepEqual(parseServedModels(null), []);
  assert.deepEqual(parseServedModels({ models: "nope" }), []);
});

test("only loopback http endpoints are admissible", () => {
  assert.equal(isLoopbackBase("http://127.0.0.1:11434"), true);
  assert.equal(isLoopbackBase("http://localhost:11434"), true);
  assert.equal(isLoopbackBase("https://127.0.0.1:11434"), false);
  assert.equal(isLoopbackBase("http://192.168.1.5:11434"), false);
  assert.equal(isLoopbackBase("http://ollama.example.com"), false);
  assert.equal(isLoopbackBase("not a url"), false);
});

test("skip reasons name exactly what is missing and never fake a model", () => {
  const base = { enabled: true, base: "http://127.0.0.1:11434", served: SERVED, wanted: [] };
  assert.equal(skipReason(base), null);
  assert.match(skipReason({ ...base, enabled: false }), /ORVLET_TEST_REAL_DEBATE=1/u);
  assert.match(skipReason({ ...base, base: "http://10.0.0.2:11434" }), /never leaves this Mac/u);
  assert.match(skipReason({ ...base, served: null }), /unreachable.*not faking it/u);
  assert.match(
    skipReason({ ...base, wanted: ["small:latest", "ghost:latest"] }),
    /not served locally: ghost:latest \(served: /u,
  );
  assert.match(skipReason({ ...base, served: SERVED.slice(0, 1) }), /at least two distinct/u);
  assert.match(skipReason({ ...base, served: [] }), /at least two distinct.*served: none/u);
});

test("chosen models default to the smallest served, bounded; wanted order wins", () => {
  assert.equal(chooseModels(SERVED).length, MAX_DISTINCT_MODELS);
  assert.deepEqual(
    chooseModels(SERVED).map((model) => model.name),
    ["nosize:latest", "small:latest", "mid:latest"],
  );
  assert.deepEqual(
    chooseModels(SERVED, ["big:latest", "small:latest", "big:latest"]).map((model) => model.name),
    ["big:latest", "small:latest"],
  );
});

test("an 8-seat plan alternates sides, spreads models and seats the judge on the largest", () => {
  const chosen = chooseModels(SERVED, ["small:latest", "big:latest"]);
  const plan = planDebateSeats(chosen, 8);
  assert.equal(plan.speakers.length, 7);
  assert.deepEqual(
    plan.speakers.map((seat) => seat.name),
    ["Pro 1", "Con 1", "Pro 2", "Con 2", "Pro 3", "Con 3", "Pro 4"],
  );
  assert.deepEqual(
    plan.speakers.map((seat) => seat.modelId),
    ["small:latest", "big:latest", "small:latest", "big:latest", "small:latest", "big:latest", "small:latest"],
  );
  assert.equal(plan.judge.modelId, "big:latest");
  assert.equal(plan.judge.role, "judge");
  assert.match(plan.judge.persona, /VERDICT:/u);
  assert.ok(plan.speakers.every((seat) => seat.persona.includes("two short sentences")));
  assert.equal(new Set([...plan.speakers, plan.judge].map((seat) => seat.name)).size, 8);
  assert.equal(expectedSpeakerTurns(plan, 2), 14);
});

test("row order keeps the preset's judge in row 3 with speakers around it", () => {
  const plan = planDebateSeats(chooseModels(SERVED, ["small:latest", "big:latest"]), 6);
  const rows = seatsInRowOrder(plan);
  assert.deepEqual(
    rows.map((seat) => seat.role),
    ["speaker", "speaker", "judge", "speaker", "speaker", "speaker"],
  );
  assert.deepEqual(
    rows.filter((seat) => seat.role === "speaker").map((seat) => seat.name),
    plan.speakers.map((seat) => seat.name),
  );
});

test("plans below six seats or without two models are refused; there is no upper seat bound", () => {
  const chosen = chooseModels(SERVED, ["small:latest", "big:latest"]);
  assert.throws(() => planDebateSeats(chosen, 5), /at least 6 participants/u);
  assert.throws(() => planDebateSeats(chosen.slice(0, 1), 8), /at least two/u);
  const big = planDebateSeats(chosen, 72);
  assert.equal(big.speakers.length, 71);
  assert.equal(new Set(seatsInRowOrder(big).map((seat) => seat.name.toLowerCase())).size, 72, "72 distinct names");
  assert.ok(big.speakers.every((seat) => seat.name.length <= 24), "names stay within the 24-character rule");
});

test("max turns covers every speaker turn within the room's 200-turn ceiling, or the plan is refused", () => {
  const chosen = chooseModels(SERVED, ["small:latest", "big:latest"]);
  assert.equal(debateMaxTurns(planDebateSeats(chosen, 8), 2), 40, "small debates keep the old 40");
  assert.equal(debateMaxTurns(planDebateSeats(chosen, 72), 1), 76, "71 speaker turns plus a margin");
  assert.equal(debateMaxTurns(planDebateSeats(chosen, 200), 1), ROOM_TURN_CEILING);
  assert.throws(() => debateMaxTurns(planDebateSeats(chosen, 72), 3), /213 speaker turns exceeds the room's 200-turn ceiling/u);
});

test("the provider config registers only the chosen loopback models, keyless", () => {
  const config = ollamaProviderConfig({
    providerId: "row1599-local-ollama",
    providerName: "Row 1599 local Ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    modelIds: ["small:latest", "big:latest"],
  });
  const rule = config.config.providerConfigRules.providerRules[0];
  assert.equal(rule.templateId, "ollama");
  assert.equal(rule.config.api.baseUrl, "http://127.0.0.1:11434/v1");
  assert.deepEqual(rule.config.personalModelIds, ["small:latest", "big:latest"]);
  assert.deepEqual(config.config.defaultModelSelection, {
    providerId: "row1599-local-ollama",
    modelId: "small:latest",
  });
  assert.equal(config.config.modelConfigRules.providerModelRules.length, 2);
  assert.ok(!JSON.stringify(config).includes("fixture-model"), "no placeholder model survives");
});

test("transcript fingerprints ignore layout whitespace but not words, speakers or order", () => {
  const before = [
    { speaker: "Pro 1", status: "done", text: "Tabs  adapt\nto each reader." },
    { speaker: "Con 1", status: "done", text: "Spaces render the same everywhere." },
  ];
  const sameWords = [
    { speaker: "Pro 1", status: "done", text: "Tabs adapt to each reader." },
    { speaker: "Con 1", status: "done", text: "Spaces render the same  everywhere." },
  ];
  assert.deepEqual(transcriptFingerprint(before), transcriptFingerprint(sameWords));
  assert.notDeepEqual(
    transcriptFingerprint(before),
    transcriptFingerprint([...sameWords].reverse()),
  );
  assert.notDeepEqual(
    transcriptFingerprint(before),
    transcriptFingerprint([{ ...sameWords[0], text: "Tabs adapt to every reader." }, sameWords[1]]),
  );
  assert.equal(normalizeMessageText("  a\n\tb  "), "a b");
});
