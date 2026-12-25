// Run with: pnpm exec tsx --test packages/shared/test/aiOutcomeHistory.row3233.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { candidatesFromOutcomes, parseAiOutcomeLines, type AiOutcomeRecord } from "../src/ai-outcome-history.ts";
import { classifyPredictiveRequest } from "../src/predictive-routing.ts";
import { suggestAi } from "../src/ai-suggestion.ts";

const rec = (aiId: string, ok: boolean, durationMs: number, taskClass = "coding"): AiOutcomeRecord => ({ at: 1, aiId, title: aiId === "fake" ? "Fake Agent" : "Orvlet", location: aiId === "fake" ? "agent" : "local", taskClass, ok, durationMs });

test("outcome lines parse, a cut line is skipped, and candidates are per request class with unknown cost", () => {
  const lines = [rec("orvlet", true, 9000), rec("fake", true, 4000), rec("fake", true, 5000, "writing")].map((r) => JSON.stringify(r)).join("\n") + '\n{"at":1,"aiId"';
  const records = parseAiOutcomeLines(lines);
  assert.equal(records.length, 3);
  const coding = candidatesFromOutcomes(records, "coding");
  assert.deepEqual(coding.map((c) => [c.ai.id, c.outcomes?.samples]).sort(), [["fake", 1], ["orvlet", 1]]);
  assert.equal(coding[0]?.outcomes?.meanCostUsd, undefined);
});

test("what is learned drives a suggestion that states its reason and never switches by itself", () => {
  const records = [
    ...Array.from({ length: 6 }, () => rec("fake", true, 5000)),
    ...Array.from({ length: 4 }, (_, index) => rec("orvlet", index === 0, 60000)),
  ];
  const suggestion = suggestAi({ enabled: true, taskType: "coding", currentAiId: "orvlet", candidates: candidatesFromOutcomes(records, "coding") });
  assert.equal(suggestion.state, "suggest");
  assert.ok(suggestion.state === "suggest" && suggestion.aiId === "fake" && suggestion.switchesAutomatically === false);
  assert.match(suggestion.state === "suggest" ? suggestion.reason : "", /6 of 6 past coding runs succeeded/u);
  assert.equal(suggestAi({ enabled: false, taskType: "coding", currentAiId: "orvlet", candidates: candidatesFromOutcomes(records, "coding") }).state, "off");
});

test("the coding prompt the Electron run uses classifies as coding", () => {
  assert.equal(classifyPredictiveRequest({ prompt: "Please fix the failing unit test for my TypeScript function" }).taskClass, "coding");
});

test("known cost decides between equally good AIs, and a local model's own history makes it a candidate", () => {
  const priced = (aiId: string, title: string, location: AiOutcomeRecord["location"], durationMs: number, extra: Partial<AiOutcomeRecord>): AiOutcomeRecord[] =>
    Array.from({ length: 6 }, () => ({ ...rec(aiId, true, durationMs), title, location, ...extra }));
  const records = [
    ...priced("cheap", "Cheap Agent", "agent", 5000, { costUsd: 0.01 }),
    ...priced("dear", "Dear Agent", "agent", 5000, { costUsd: 2 }),
    ...priced("orvlet", "Orvlet", "local", 1000, { model: { providerId: "orvlet-engine", modelId: "library/lib/Giant-70B" } }),
    ...Array.from({ length: 4 }, (_, index) => rec("fallback", index === 0, 60000)),
  ];
  const candidates = candidatesFromOutcomes(records, "coding");
  assert.equal(candidates.find((c) => c.ai.id === "cheap")?.outcomes?.meanCostUsd, 0.01);
  assert.equal(candidates.find((c) => c.ai.id === "dear")?.outcomes?.meanCostUsd, 2);
  assert.equal(candidates.find((c) => c.ai.id === "fallback")?.outcomes?.meanCostUsd, undefined, "unpriced stays unknown, never free");
  const model = candidates.find((c) => c.ai.id === "model:orvlet-engine/library/lib/Giant-70B");
  assert.ok(model && model.ai.modelId === "library/lib/Giant-70B" && model.ai.providerId === "orvlet-engine" && model.outcomes?.samples === 6);
  const suggestion = suggestAi({ enabled: true, taskType: "coding", currentAiId: "fallback", candidates: candidates.filter((c) => !c.ai.id.startsWith("model:") && c.ai.id !== "orvlet") });
  assert.ok(suggestion.state === "suggest" && suggestion.aiId === "cheap", JSON.stringify(suggestion));
  const reason = suggestion.state === "suggest" ? suggestion.reason : "";
  assert.match(reason, /\$0\.01 average/u);
  assert.match(reason, /ahead of Dear Agent \(6 of 6, \$2\.00 average\)/u);
  // A candidate that does not fit this Mac is never suggested, and the reason names it.
  const withFit = suggestAi({ enabled: true, taskType: "coding", currentAiId: "fallback", candidates: candidates.map((c) => (c.ai.id.startsWith("model:") ? { ...c, localFit: "does-not-fit" as const } : c)) });
  assert.ok(withFit.state === "suggest" && !withFit.aiId.startsWith("model:"));
  assert.match(withFit.state === "suggest" ? withFit.reason : "", /not suggested, it does not fit this Mac: Giant-70B/u);
});
