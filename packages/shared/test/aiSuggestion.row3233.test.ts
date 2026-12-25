import assert from "node:assert/strict";
import test from "node:test";
import { suggestAi, type AiSuggestionCandidate } from "../src/ai-suggestion.ts";

const ai = (id: string, location: "local" | "cloud" | "agent" = "cloud") => ({
  runner: id === "orvlet" ? ("orvlet" as const) : ("external" as const),
  id,
  integration: id,
  title: id.toUpperCase(),
  location,
});
const candidates: AiSuggestionCandidate[] = [
  { ai: ai("orvlet"), outcomes: { samples: 10, successes: 4, meanLatencyMs: 30_000, meanCostUsd: 0.2 } },
  { ai: ai("codex", "agent"), outcomes: { samples: 8, successes: 7, meanLatencyMs: 40_000 } },
  { ai: ai("local", "local"), localFit: "does-not-fit", outcomes: { samples: 20, successes: 20 } },
  { ai: ai("claude"), unavailableReason: "Work offline is on", outcomes: { samples: 20, successes: 20 } },
];

test("suggests an external agent from past outcomes, with a reason, and never switches itself", () => {
  const result = suggestAi({ enabled: true, taskType: "coding", currentAiId: "orvlet", candidates });
  assert.equal(result.state, "suggest");
  if (result.state !== "suggest") return;
  assert.equal(result.aiId, "codex");
  assert.equal(result.switchesAutomatically, false);
  assert.match(result.reason, /7 of 8 past coding runs succeeded/);
  assert.match(result.reason, /cost unknown/);
  assert.match(result.reason, /ORVLET: 4 of 10/);
});

test("skips AIs that do not fit or are unavailable", () => {
  const result = suggestAi({ enabled: true, taskType: "coding", currentAiId: "orvlet", candidates });
  assert.ok(result.state === "suggest" && !["local", "claude"].includes(result.aiId));
});

test("can be turned off, and thin history gives no suggestion", () => {
  assert.deepEqual(suggestAi({ enabled: false, taskType: "coding", currentAiId: "orvlet", candidates }), { state: "off" });
  const thin = suggestAi({
    enabled: true,
    taskType: "chat",
    currentAiId: "orvlet",
    candidates: [{ ai: ai("codex"), outcomes: { samples: 1, successes: 1 } }],
  });
  assert.equal(thin.state, "none");
});

test("the current AI being best gives no suggestion", () => {
  const result = suggestAi({ enabled: true, taskType: "coding", currentAiId: "codex", candidates });
  assert.equal(result.state, "none");
});
