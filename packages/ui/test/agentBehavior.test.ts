// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentBehavior.test.ts
// specs/agent-profiles.md ("Default agent for new tasks"), specs/magic-keywords.md (composer chips
// and the submission) and specs/mixture-of-agents.md (the /moa menu entry and model references).
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelSelectionView } from "@orvlet/services";
import {
  readDraftAgentProfileId,
  selectDraftAgentProfile,
  useDraftAgentProfileStore,
} from "../src/store/draftAgentProfileStore.js";
import {
  activeMagicKeywords,
  applyMagicKeywordsToSubmission,
  buildMagicKeywordChips,
  magicKeywordModelInfos,
} from "../src/v4/composer/magicKeywordChips.js";
import { MULTI_AGENT_APP_COMMANDS, moaModelRefs } from "../src/v4/multiAgentSlashCommands.js";

test("the default agent seeds drafts without a choice; an explicit Default is kept; reset returns to it", () => {
  const store = useDraftAgentProfileStore.getState();
  store.setDefault({ profileId: "orchestrator", profileName: "Orchestrator" });
  const revision = useDraftAgentProfileStore.getState().defaultRevision;
  assert.equal(readDraftAgentProfileId("/w"), "orchestrator");
  store.choose("/w", { profileId: "default", profileName: "Default" });
  assert.equal(readDraftAgentProfileId("/w"), undefined, "an explicit Default choice is not replaced by the default agent");
  assert.equal(selectDraftAgentProfile(useDraftAgentProfileStore.getState(), "/w")?.profileId, "default");
  store.reset("/w");
  assert.equal(readDraftAgentProfileId("/w"), "orchestrator", "after the task is created the draft returns to the setting");
  store.setDefault({ profileId: "orchestrator", profileName: "Orchestrator" });
  assert.equal(useDraftAgentProfileStore.getState().defaultRevision, revision, "no change, no revision");
  store.setDefault(null);
  assert.equal(readDraftAgentProfileId("/w"), undefined);
  assert.ok(useDraftAgentProfileStore.getState().defaultRevision > revision);
});

const view = {
  revision: 1,
  providers: [
    {
      providerId: "cloud",
      providerName: "Cloud",
      config: {},
      models: [
        { modelId: "big", config: { enabled: true, optionSpecs: { reasoningLevel: { values: ["low", "medium", "high"] } } } },
      ],
    },
    {
      providerId: "local",
      providerName: "Local",
      config: {},
      models: [
        { modelId: "small", config: { enabled: true, optionSpecs: { reasoningLevel: { values: ["default"] } } } },
        { modelId: "off", config: { enabled: false } },
      ],
    },
  ],
} as unknown as ModelSelectionView;

const keywords = [
  { id: "k1", word: "ultrathink", reasoningLevel: "high" },
  { id: "k2", word: "quick", model: { providerId: "local", modelId: "small" } },
];
const submission = Object.freeze({
  mode: "build" as const,
  planEnabled: true,
  modelSelection: Object.freeze({ providerId: "cloud", modelId: "big", options: Object.freeze({ reasoningLevel: "medium" }) }),
});

test("chips describe each keyword; ignored keywords and slash commands have none", () => {
  const models = magicKeywordModelInfos(view);
  assert.deepEqual(models.map((model) => [model.modelId, model.enabled]), [["big", true], ["small", true], ["off", false]]);
  const matches = activeMagicKeywords("ultrathink about it, quick", keywords, new Set());
  const chips = buildMagicKeywordChips(matches, models, submission.modelSelection);
  assert.deepEqual(chips.map((chip) => [chip.word, chip.effect]), [["ultrathink", "High reasoning"], ["quick", "local/small"]]);
  assert.match(chips[0]!.note ?? "", /High reasoning is not offered by small/u, "the model switch makes high unavailable");
  assert.deepEqual(activeMagicKeywords("ultrathink", keywords, new Set(["k1"])), []);
  assert.deepEqual(activeMagicKeywords("/goal ultrathink", keywords, new Set()), []);
});

test("the submission changes only its model selection; mode and plan are copied", () => {
  const models = magicKeywordModelInfos(view);
  const high = applyMagicKeywordsToSubmission(submission, activeMagicKeywords("ultrathink", keywords, new Set()), models);
  assert.deepEqual(high, { mode: "build", planEnabled: true, modelSelection: { providerId: "cloud", modelId: "big", options: { reasoningLevel: "high" } } });
  assert.ok(Object.isFrozen(high) && Object.isFrozen(high.modelSelection));
  const small = applyMagicKeywordsToSubmission(submission, activeMagicKeywords("quick", keywords, new Set()), models);
  assert.deepEqual(small.modelSelection, { providerId: "local", modelId: "small", options: { reasoningLevel: "default" } });
  assert.equal(small.mode, "build");
  assert.equal(small.planEnabled, true);
  assert.equal(applyMagicKeywordsToSubmission(submission, [], models), submission);
});

test("/moa is an app command and resolves only enabled models", () => {
  assert.ok(MULTI_AGENT_APP_COMMANDS.some((command) => command.value === "moa" && command.insertText === "/moa "));
  assert.deepEqual(moaModelRefs(view), [
    { providerId: "cloud", modelId: "big" },
    { providerId: "local", modelId: "small" },
  ]);
});

test("a behavior keyword's chip names its instruction and the submission is unchanged", () => {
  const models = magicKeywordModelInfos(view);
  const orchestrate = { id: "k3", word: "orchestrate", instruction: "Split the work and run the parts in parallel with subagents, then combine them." };
  const matches = activeMagicKeywords("orchestrate the refactor", [orchestrate], new Set());
  const chips = buildMagicKeywordChips(matches, models, submission.modelSelection);
  assert.equal(chips[0]?.word, "orchestrate");
  assert.match(chips[0]?.effect ?? "", /^adds “Split the work and run the parts in parallel with subagents…”$/u);
  assert.equal(applyMagicKeywordsToSubmission(submission, matches, models), submission);
});
